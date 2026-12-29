import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AskRecord } from '../shared/contracts/asks.js';
import { TaskStore, type Task } from '../core/tasks.js';
import type { LaunchOpts } from '../shared/contracts/launch.js';
import type { AgentEvent, Anomaly } from '../core/types.js';
import {
  AutomationKillSwitchError,
  DrainModeError,
  HostLoadAdmissionError,
  PendingQueueFullError,
  QuotaHeadroomAdmissionError,
  SpawnBurstLimitError,
  type LaunchResult,
  type LaunchTaskServerOptions,
} from './launch-service.js';
import { CHAIN_HELD_LOG_INTERVAL_MS, CHAIN_IDLE_COMPLETE_MS, CHAIN_SIGNAL_CLOSE_CEILING_MS, CHAIN_SIGNAL_SETTLE_MS, PlaybookChainService } from './playbook-chain-service.js';
import type { PreparePlaybookLaunchInput, PreparedPlaybookLaunch } from './use-cases/playbook-launch.js';
import { operatorDraftRegistry } from './operator-draft-registry.js';

const HOUR = 60 * 60_000;

afterEach(() => {
  vi.useRealTimers();
});

/**
 * Harness around a real TaskStore. `launchTask` mimics the real launcher's
 * contract the service relies on: it creates the task with the server-only
 * `chain` stamp, then starts it with one session.
 */
function harness(opts: {
  launchImpl?: (o: LaunchOpts, s?: LaunchTaskServerOptions) => Promise<LaunchResult>;
  flushTasks?: () => Promise<void>;
  logger?: { info: (msg: string) => void; warn: (msg: string) => void };
  reclaimWorktree?: (task: Task) => Promise<void>;
  listAsks?: () => readonly AskRecord[];
} = {}) {
  // One clock for everything: TaskStore stamps createdAt/finishedAt with
  // `new Date()`, the service reads `now()`; both must agree.
  vi.useFakeTimers({ toFake: ['Date'] });
  let nowMs = Date.parse('2026-11-14T20:00:00.000Z');
  vi.setSystemTime(nowMs);
  const taskStore = new TaskStore();
  const anomalies = new Map<string, Anomaly | null>();
  const events = new Map<string, AgentEvent[]>();
  const subagents = new Map<string, number>();
  const launches: Array<{ opts: LaunchOpts; server: LaunchTaskServerOptions | undefined }> = [];
  const prepareInputs: PreparePlaybookLaunchInput[] = [];

  const realLaunch = async (o: LaunchOpts, s?: LaunchTaskServerOptions): Promise<LaunchResult> => {
    const task = taskStore.createTask({
      prompt: o.prompt,
      cwd: o.cwd,
      parentTaskId: o.parentTaskId,
      agentType: o.agentType === 'claude-code' || o.agentType === undefined ? 'claude-code' : 'claude-code',
      playbookId: o.playbookId,
      playbookSource: o.playbookSource,
      playbookParameterValues: o.playbookParameterValues,
      launchSource: o.launchSource,
      autoCloseOnSignal: o.autoCloseOnSignal,
      unattended: o.unattended,
      ...(s?.chain ? { chain: s.chain } : {}),
    });
    taskStore.startTask(task.id);
    taskStore.addSession(task.id, {
      tmuxSession: `kookr-${task.id}`,
      agentType: 'claude-code',
      cwd: o.cwd,
      createdAt: new Date(nowMs),
    });
    return { task: taskStore.getTask(task.id)!, queued: false } as LaunchResult;
  };
  const launchTask = vi.fn(async (o: LaunchOpts, s?: LaunchTaskServerOptions) => {
    launches.push({ opts: o, server: s });
    return (opts.launchImpl ?? realLaunch)(o, s);
  });
  const completeIdleIteration = vi.fn(async (task: Task, _how: 'signalled' | 'idle', stillIdle: () => boolean) => {
    if (!stillIdle()) return false;
    taskStore.completeTask(task.id, { source: 'unknown', reason: 'completed_normal' });
    return true;
  });
  const prepare = async (input: PreparePlaybookLaunchInput): Promise<PreparedPlaybookLaunch> => {
    prepareInputs.push(input);
    return {
      playbook: { id: input.playbookPath } as PreparedPlaybookLaunch['playbook'],
      deliveryPolicy: 'pre-authorized',
      launchOpts: {
        prompt: 'PLAYBOOK BODY',
        cwd: input.taskTargetCwd ?? input.cwd ?? '/repo',
        name: 'Research',
        playbookId: input.playbookPath,
        playbookSource: { id: input.playbookPath, scope: input.scope ?? 'project', sourceCwd: '/repo', sourceDigest: 'd' },
        playbookParameterValues: input.parameterValues,
        agentType: input.agentType,
      },
    };
  };
  const service = new PlaybookChainService({
    taskStore,
    launchTask,
    resolveAutomationProjectId: async () => 'local/repo',
    monitor: {
      getCurrentAnomaly: (id) => anomalies.get(id) ?? null,
      getAgentEvents: (id) => events.get(id) ?? [],
      getOutstandingSubagentCount: (id) => subagents.get(id) ?? 0,
    },
    completeIteration: completeIdleIteration,
    preparePlaybookLaunch: prepare,
    now: () => new Date(nowMs),
    ...(opts.listAsks ? { listAsks: opts.listAsks } : {}),
    ...(opts.flushTasks ? { flushTasks: opts.flushTasks } : {}),
    ...(opts.logger ? { logger: opts.logger } : {}),
    ...(opts.reclaimWorktree ? { reclaimWorktree: opts.reclaimWorktree } : {}),
  });

  return {
    taskStore,
    service,
    launches,
    prepareInputs,
    launchTask,
    completeIdleIteration,
    advance: (ms: number) => { nowMs += ms; vi.setSystemTime(nowMs); },
    nowMs: () => nowMs,
    /** Agent parked at its prompt after a clean Stop (optionally with background work still running). */
    setIdle: (task: Task, idle: boolean, extra: { backgroundTasks?: number; subagents?: number } = {}) => {
      const id = `kookr-${task.id}`;
      anomalies.set(id, idle
        ? { agentId: id, type: 'needs_input', subType: 'stop', severity: 'info', explanation: '', detectedAt: new Date() } as Anomaly
        : null);
      events.set(id, idle
        ? [{ type: 'stop', sessionId: 's', lastMessage: 'Done.', activeBackgroundTaskCount: extra.backgroundTasks ?? 0 } as AgentEvent]
        : [{ type: 'tool_use', sessionId: 's', toolName: 'Bash' } as AgentEvent]);
      subagents.set(id, extra.subagents ?? 0);
    },
    /** Let a running iteration work for `ranMs`, then have its agent complete it. */
    finish: (task: Task, ranMs = HOUR / 2) => {
      nowMs += ranMs;
      vi.setSystemTime(nowMs);
      taskStore.completeTask(task.id, { source: 'task_self', reason: 'completed_normal' });
    },
    chainTasks: (chainId: string) => service.listChain(chainId),
  };
}

async function startResearchChain(h: ReturnType<typeof harness>, spec: { maxIterations?: number; durationMinutes?: number }) {
  const result = await h.service.startChain({
    cwd: '/repo',
    playbookPath: 'agentic-capability-research.md',
    parameterValues: { subject: 'memory-architecture' },
    spec,
    launchSource: 'websocket',
  });
  return result.task;
}

describe('PlaybookChainService.startChain', () => {
  it('stamps iteration 1 with its own id as chain id and launches it unattended, auto-closing, undeduplicated', async () => {
    const h = harness();
    const task = await startResearchChain(h, { maxIterations: 3 });
    expect(task.chain).toMatchObject({ iteration: 1, maxIterations: 3, unhealthyStreak: 0 });
    expect(task.chain!.chainId).toMatch(/^[0-9a-f-]{36}$/);
    const [{ opts }] = h.launches;
    expect(opts.prompt.startsWith('## Kookr chain — iteration 1 of 3')).toBe(true);
    expect(opts.prompt).toContain('PLAYBOOK BODY');
    expect(opts).toMatchObject({ autoCloseOnSignal: true, unattended: true, disableDedup: true, launchSource: 'websocket' });
  });
});

describe('PlaybookChainService sweep', () => {
  it('runs exactly N iterations, one at a time, linked by parentTaskId', async () => {
    const h = harness();
    const first = await startResearchChain(h, { maxIterations: 3 });
    for (let i = 0; i < 6; i++) {
      await h.service.sweep();
      const live = h.taskStore.viewTasks().filter((t) => t.chain && t.status === 'inProgress');
      expect(live.length).toBeLessThanOrEqual(1);
      const tip = h.service.findTip(first.chain!.chainId)!;
      if (tip.status === 'inProgress') h.finish(tip);
    }
    await h.service.sweep();
    const members = h.chainTasks(first.chain!.chainId);
    expect(members.map((t) => t.chain!.iteration)).toEqual([1, 2, 3]);
    expect(members[1].parentTaskId).toBe(members[0].id);
    expect(members[2].parentTaskId).toBe(members[1].id);
    expect(members[2].chain!.ended?.reason).toBe('iterations_reached');
    expect(members[0].chain!.successorTaskId).toBe(members[1].id);
    // Successors are autonomous chain launches pinned to the tip's agent, never manual relaunches.
    const successorLaunch = h.launches[1];
    expect(successorLaunch.opts).toMatchObject({ launchSource: 'chain', parentTaskId: members[0].id, agentType: 'claude-code' });
    expect(successorLaunch.opts.userInitiatedRelaunch).toBeUndefined();
    expect(successorLaunch.server).toMatchObject({ automationProjectId: 'local/repo' });
    expect(h.prepareInputs[1]).not.toHaveProperty('parentTaskId');
    // Same playbook, parameters, source checkout and target directory as iteration 1.
    expect(h.prepareInputs[1]).toMatchObject({
      playbookPath: 'agentic-capability-research.md',
      scope: 'project',
      parameterValues: { subject: 'memory-architecture' },
      playbookSourceCwd: '/repo',
      taskTargetCwd: '/repo',
      taskTargetCwdExplicit: false,
    });
  });

  it('waits while an iteration runs and never launches twice for one boundary', async () => {
    const h = harness();
    const first = await startResearchChain(h, { maxIterations: 5 });
    await h.service.sweep();
    expect(h.launches).toHaveLength(1);
    h.finish(first);
    await Promise.all([h.service.sweep(), h.service.sweep()]);
    await h.service.sweep();
    expect(h.launches).toHaveLength(2);
  });

  it('adopts a successor that already exists (crash after launch, before the link was recorded)', async () => {
    const h = harness();
    const first = await startResearchChain(h, { maxIterations: 5 });
    h.finish(first);
    // Simulate: the successor was created and stamped, then the server died
    // before the predecessor recorded successorTaskId.
    h.taskStore.createTask({ prompt: 'x', cwd: '/repo', parentTaskId: first.id, chain: { ...first.chain!, iteration: 2 } });
    await h.service.sweep();
    expect(h.launches).toHaveLength(1);
  });

  it('never relaunches from an iteration whose successor was deleted', async () => {
    const h = harness();
    const first = await startResearchChain(h, { maxIterations: 5 });
    h.finish(first);
    await h.service.sweep();
    const second = h.service.findTip(first.chain!.chainId)!;
    expect(second.chain!.iteration).toBe(2);
    h.taskStore.cancelTask(second.id, { source: 'user', reason: 'manual' });
    h.taskStore.deleteTask(second.id);
    await h.service.sweep();
    await h.service.sweep();
    expect(h.launches).toHaveLength(2);
  });

  it('ends at the first boundary after the deadline and lets the running iteration finish', async () => {
    const h = harness();
    const first = await startResearchChain(h, { durationMinutes: 60 });
    h.advance(90 * 60_000);
    await h.service.sweep();
    expect(h.service.findTip(first.chain!.chainId)!.status).toBe('inProgress');
    h.finish(first);
    await h.service.sweep();
    expect(h.launches).toHaveLength(1);
    expect(h.service.findTip(first.chain!.chainId)!.chain!.ended?.reason).toBe('deadline_reached');
  });

  it('ends the chain when the operator cancels the running iteration', async () => {
    const h = harness();
    const first = await startResearchChain(h, { maxIterations: 5 });
    h.taskStore.cancelTask(first.id, { source: 'user', reason: 'manual' });
    await h.service.sweep();
    expect(h.launches).toHaveLength(1);
    expect(h.service.findTip(first.chain!.chainId)!.chain!.ended?.reason).toBe('iteration_cancelled');
  });

  it('keeps going after a watchdog kill, counting it as unhealthy', async () => {
    const h = harness();
    const first = await startResearchChain(h, { maxIterations: 5 });
    h.taskStore.terminateTask(first.id, { reason: 'timeout' });
    await h.service.sweep();
    const tip = h.service.findTip(first.chain!.chainId)!;
    expect(tip.chain).toMatchObject({ iteration: 2, unhealthyStreak: 1 });
  });

  it('ends with runaway when iterations keep finishing instantly', async () => {
    const h = harness();
    const first = await startResearchChain(h, { durationMinutes: 600 });
    for (let i = 0; i < 5; i++) {
      const tip = h.service.findTip(first.chain!.chainId)!;
      if (tip.status === 'inProgress') h.finish(tip, 10_000);
      await h.service.sweep();
    }
    const members = h.chainTasks(first.chain!.chainId);
    expect(members).toHaveLength(3);
    expect(members[2].chain!.ended?.reason).toBe('runaway');
  });
});

describe('PlaybookChainService.stopChain', () => {
  it('stops after the current iteration, from any member id, recording who asked', async () => {
    const h = harness();
    const first = await startResearchChain(h, { maxIterations: 5 });
    h.finish(first);
    await h.service.sweep();
    const result = await h.service.stopChain(first.id, 'agent', 'no questions left');
    expect(result).toMatchObject({ ok: true, alreadyRequested: false });
    const tip = h.service.findTip(first.chain!.chainId)!;
    expect(tip.chain!.stopRequest).toMatchObject({ by: 'agent', reason: 'no questions left' });
    expect(await h.service.stopChain(tip.id, 'operator')).toMatchObject({ ok: true, alreadyRequested: true });
    h.finish(tip);
    await h.service.sweep();
    expect(h.launches).toHaveLength(2);
    expect(h.service.findTip(first.chain!.chainId)!.chain!.ended).toMatchObject({ reason: 'stopped', detail: 'no questions left' });
    expect(await h.service.stopChain(first.id, 'operator')).toMatchObject({ ok: false, status: 409 });
  });

  it('carries a stop that lands while the successor launch is in flight onto the new tip', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let calls = 0;
    // eslint-disable-next-line prefer-const
    let h: ReturnType<typeof harness>;
    const slowLaunch = async (o: LaunchOpts, s?: LaunchTaskServerOptions) => {
      calls++;
      if (calls === 2) await gate;
      const task = h.taskStore.createTask({ prompt: o.prompt, cwd: o.cwd, parentTaskId: o.parentTaskId, playbookSource: o.playbookSource, ...(s?.chain ? { chain: s.chain } : {}) });
      h.taskStore.startTask(task.id);
      h.taskStore.addSession(task.id, { tmuxSession: `kookr-${task.id}`, agentType: 'claude-code', cwd: o.cwd, createdAt: new Date(Date.now()) });
      return { task: h.taskStore.getTask(task.id)!, queued: false } as LaunchResult;
    };
    const savedStops: unknown[] = [];
    const flushTasks = vi.fn(async () => {
      savedStops.push(h.service.findTip(h.taskStore.viewTasks()[0].chain!.chainId)?.chain?.stopRequest);
    });
    h = harness({ launchImpl: slowLaunch, flushTasks });
    const first = await startResearchChain(h, { maxIterations: 5 });
    h.finish(first);
    const sweeping = h.service.sweep();
    await Promise.resolve();
    expect(await h.service.stopChain(first.id, 'operator', 'enough')).toMatchObject({ ok: true });
    release();
    await sweeping;
    const tip = h.service.findTip(first.chain!.chainId)!;
    expect(tip.chain!.iteration).toBe(2);
    expect(tip.chain!.stopRequest).toMatchObject({ reason: 'enough' });
    // The copy onto the new tip is saved too: after a crash, that task is the tip.
    expect(flushTasks).toHaveBeenCalledTimes(2);
    expect(savedStops[1]).toMatchObject({ reason: 'enough' });
  });

  it('rejects tasks that are not in a chain', async () => {
    const h = harness();
    const plain = h.taskStore.createTask({ prompt: 'p', cwd: '/repo' });
    expect(await h.service.stopChain(plain.id, 'operator')).toMatchObject({ ok: false, status: 409 });
    expect(await h.service.stopChain('nope', 'operator')).toMatchObject({ ok: false, status: 404 });
  });

  it('saves the stop request before acknowledging it', async () => {
    let releaseSave!: () => void;
    let savedStop: unknown;
    // eslint-disable-next-line prefer-const
    let h: ReturnType<typeof harness>;
    const flushTasks = vi.fn(() => {
      savedStop = h.service.findTip(first.chain!.chainId)!.chain!.stopRequest;
      return new Promise<void>((resolve) => { releaseSave = resolve; });
    });
    h = harness({ flushTasks });
    const first = await startResearchChain(h, { maxIterations: 5 });
    let acknowledged = false;
    const stopping = h.service.stopChain(first.id, 'operator', 'enough').then((result) => { acknowledged = true; return result; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(flushTasks).toHaveBeenCalledTimes(1);
    expect(savedStop).toMatchObject({ by: 'operator', reason: 'enough' });
    // Not acknowledged while the save is still running.
    expect(acknowledged).toBe(false);
    releaseSave();
    expect(await stopping).toMatchObject({ ok: true, alreadyRequested: false });
    // A repeated request also waits for a save: the first may not have landed yet.
    const again = h.service.stopChain(first.id, 'operator');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(flushTasks).toHaveBeenCalledTimes(2);
    releaseSave();
    expect(await again).toMatchObject({ ok: true, alreadyRequested: true });
    // Refusals record nothing, so there is nothing to save.
    expect(await h.service.stopChain('nope', 'operator')).toMatchObject({ ok: false });
    expect(flushTasks).toHaveBeenCalledTimes(2);
  });

  it('still acknowledges a stop whose save failed, and logs it', async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const h = harness({ flushTasks: async () => { throw new Error('disk full'); }, logger });
    const first = await startResearchChain(h, { maxIterations: 5 });
    expect(await h.service.stopChain(first.id, 'operator')).toMatchObject({ ok: true });
    expect(h.service.findTip(first.chain!.chainId)!.chain!.stopRequest).toBeDefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('not yet saved: disk full'));
  });
});

describe('launch failures', () => {
  it('holds on SAFE MODE without counting, and ends after three real failures', async () => {
    let mode: 'safe' | 'broken' = 'safe';
    let calls = 0;
    // eslint-disable-next-line prefer-const
    let h: ReturnType<typeof harness>;
    const flaky = async (o: LaunchOpts, s?: LaunchTaskServerOptions): Promise<LaunchResult> => {
      calls++;
      if (calls > 1) {
        if (mode === 'safe') throw new AutomationKillSwitchError('safe_mode');
        throw new Error('playbook file vanished');
      }
      const task = h.taskStore.createTask({ prompt: o.prompt, cwd: o.cwd, playbookSource: o.playbookSource, ...(s?.chain ? { chain: s.chain } : {}) });
      h.taskStore.startTask(task.id);
      h.taskStore.addSession(task.id, { tmuxSession: `kookr-${task.id}`, agentType: 'claude-code', cwd: o.cwd, createdAt: new Date(Date.now()) });
      return { task: h.taskStore.getTask(task.id)!, queued: false } as LaunchResult;
    };
    h = harness({ launchImpl: flaky });
    const first = await startResearchChain(h, { maxIterations: 5 });
    h.finish(first);
    for (let i = 0; i < 5; i++) await h.service.sweep();
    expect(h.service.findTip(first.chain!.chainId)!.chain!.ended).toBeUndefined();
    mode = 'broken';
    for (let i = 0; i < 2; i++) await h.service.sweep();
    expect(h.service.findTip(first.chain!.chainId)!.chain!.ended).toBeUndefined();
    await h.service.sweep();
    expect(h.service.findTip(first.chain!.chainId)!.chain!.ended).toMatchObject({ reason: 'launch_failed', detail: 'playbook file vanished' });
  });
});

describe('idle backstop', () => {
  it('never idle-completes a tip while the operator has an unsent draft in its terminal', async () => {
    const h = harness();
    const first = await startResearchChain(h, { maxIterations: 3 });
    const sessionId = `kookr-${first.id}`;
    h.setIdle(first, true);
    operatorDraftRegistry.record(sessionId, { text: 'une consigne en cours' });
    try {
      await h.service.sweep();
      h.advance(CHAIN_IDLE_COMPLETE_MS * 2);
      await h.service.sweep();
      expect(h.completeIdleIteration).not.toHaveBeenCalled();
    } finally {
      operatorDraftRegistry.clear(sessionId);
    }
  });

  it('completes an iteration idle at its prompt for the hold period, then advances the chain', async () => {
    const h = harness();
    const first = await startResearchChain(h, { maxIterations: 3 });
    h.setIdle(first, true);
    await h.service.sweep();
    h.advance(CHAIN_IDLE_COMPLETE_MS - 1_000);
    await h.service.sweep();
    expect(h.completeIdleIteration).not.toHaveBeenCalled();
    h.advance(2_000);
    await h.service.sweep();
    expect(h.completeIdleIteration).toHaveBeenCalledTimes(1);
    // The agent went idle right after starting (the harness session began at
    // launch), so this immediate stall counts against the runaway breaker.
    expect(h.taskStore.getTask(first.id)!.chain!.idleClosedAfterActiveMs).toBe(0);
    await h.service.sweep();
    expect(h.service.findTip(first.chain!.chainId)!.chain).toMatchObject({ iteration: 2, unhealthyStreak: 1 });
  });

  it('counts an idle close after real work as healthy, so forgetful agents never end a chain', async () => {
    const h = harness();
    const first = await startResearchChain(h, { maxIterations: 3 });
    h.advance(40 * 60_000); // 40 minutes of work, then the agent stops without closing.
    h.setIdle(first, true);
    await h.service.sweep();
    h.advance(CHAIN_IDLE_COMPLETE_MS + 1_000);
    await h.service.sweep();
    expect(h.taskStore.getTask(first.id)!.chain!.idleClosedAfterActiveMs).toBe(40 * 60_000);
    await h.service.sweep();
    expect(h.service.findTip(first.chain!.chainId)!.chain).toMatchObject({ iteration: 2, unhealthyStreak: 0 });
  });

  it('never closes a lead parked on background work or waiting on subagents, however long it waits', async () => {
    const h = harness();
    const first = await startResearchChain(h, { maxIterations: 3 });
    h.setIdle(first, true, { backgroundTasks: 1 });
    await h.service.sweep();
    h.advance(3 * HOUR);
    await h.service.sweep();
    h.setIdle(first, true, { subagents: 2 });
    await h.service.sweep();
    h.advance(3 * HOUR);
    await h.service.sweep();
    expect(h.completeIdleIteration).not.toHaveBeenCalled();
  });

  it('skips the completion when the agent wakes up during the final check', async () => {
    const h = harness();
    const first = await startResearchChain(h, { maxIterations: 3 });
    h.setIdle(first, true);
    await h.service.sweep();
    h.advance(CHAIN_IDLE_COMPLETE_MS + 1_000);
    h.completeIdleIteration.mockImplementationOnce(async (_task: Task, _how: 'signalled' | 'idle', stillIdle: () => boolean) => {
      h.setIdle(first, false);
      return stillIdle();
    });
    await h.service.sweep();
    expect(h.taskStore.getTask(first.id)!.status).toBe('inProgress');
    expect(h.taskStore.getTask(first.id)!.chain!.idleClosedAfterActiveMs).toBeUndefined();
  });

  it('restarts the hold when the agent becomes active again', async () => {
    const h = harness();
    const first = await startResearchChain(h, { maxIterations: 3 });
    h.setIdle(first, true);
    await h.service.sweep();
    h.advance(CHAIN_IDLE_COMPLETE_MS - 1_000);
    h.setIdle(first, false);
    await h.service.sweep();
    h.setIdle(first, true);
    h.advance(2_000);
    await h.service.sweep();
    h.advance(CHAIN_IDLE_COMPLETE_MS - 5_000);
    await h.service.sweep();
    expect(h.completeIdleIteration).not.toHaveBeenCalled();
  });

  it('never completes a live AskUserQuestion', async () => {
    const h = harness();
    const first = await startResearchChain(h, { maxIterations: 3 });
    h.setIdle(first, false);
    const anomaly = { agentId: `kookr-${first.id}`, type: 'needs_input', subType: 'ask_user_question', severity: 'info', explanation: '', detectedAt: new Date() } as Anomaly;
    const svc = new PlaybookChainService({
      taskStore: h.taskStore,
      launchTask: h.launchTask,
      resolveAutomationProjectId: async () => 'local/repo',
      monitor: {
        getCurrentAnomaly: () => anomaly,
        getAgentEvents: () => [{ type: 'stop', sessionId: 's', lastMessage: '?' } as AgentEvent],
        getOutstandingSubagentCount: () => 0,
      },
      completeIteration: h.completeIdleIteration,
      now: () => new Date(h.nowMs()),
    });
    await svc.sweep();
    h.advance(CHAIN_IDLE_COMPLETE_MS * 3);
    await svc.sweep();
    expect(h.completeIdleIteration).not.toHaveBeenCalled();
  });

  it('never idle-completes a tip with an active completion hold', async () => {
    const h = harness();
    const first = await startResearchChain(h, { maxIterations: 3 });
    h.setIdle(first, true);
    h.taskStore.setCompletionHold(first.id, { hold: { markedAt: new Date(h.nowMs()).toISOString() } });
    await h.service.sweep();
    h.advance(CHAIN_IDLE_COMPLETE_MS * 2);
    await h.service.sweep();
    expect(h.completeIdleIteration).not.toHaveBeenCalled();
    expect(h.taskStore.getTask(first.id)?.status).toBe('inProgress');
  });
});

describe('signalled tips', () => {
  function signal(h: ReturnType<typeof harness>, task: Task) {
    h.taskStore.viewTasks().find((t) => t.id === task.id)!.pendingSignal = {
      kind: 'completion_ready',
      raisedAt: new Date(h.nowMs()).toISOString(),
    } as Task['pendingSignal'];
  }

  it('closes a tip that raised completion-ready once its turn has ended, without the generic review delay', async () => {
    const h = harness();
    const first = await startResearchChain(h, { maxIterations: 3 });
    h.advance(30 * 60_000); // the run itself took 30 minutes
    h.setIdle(first, true);
    signal(h, first);
    await h.service.sweep();
    expect(h.completeIdleIteration).not.toHaveBeenCalled();
    h.advance(CHAIN_SIGNAL_SETTLE_MS + 1_000);
    await h.service.sweep();
    expect(h.completeIdleIteration).toHaveBeenCalledWith(expect.objectContaining({ id: first.id }), 'signalled', expect.any(Function));
    await h.service.sweep();
    // A signalled close is a normal, healthy iteration end.
    expect(h.service.findTip(first.chain!.chainId)!.chain).toMatchObject({ iteration: 2, unhealthyStreak: 0 });
  });

  it('does not close a signalled tip while the operator has an unsent draft in its terminal', async () => {
    const h = harness();
    const first = await startResearchChain(h, { maxIterations: 3 });
    const sessionId = `kookr-${first.id}`;
    h.setIdle(first, true);
    signal(h, first);
    operatorDraftRegistry.record(sessionId, { text: 'encore une chose' });
    try {
      h.advance(CHAIN_SIGNAL_CLOSE_CEILING_MS + 1_000);
      await h.service.sweep();
      expect(h.completeIdleIteration).not.toHaveBeenCalled();

      operatorDraftRegistry.record(sessionId, { text: '\r' });
      await h.service.sweep();
      expect(h.completeIdleIteration).toHaveBeenCalledWith(expect.objectContaining({ id: first.id }), 'signalled', expect.any(Function));
    } finally {
      operatorDraftRegistry.clear(sessionId);
    }
  });

  it('waits while the agent is still mid-turn after signalling, up to a ceiling', async () => {
    const h = harness();
    const first = await startResearchChain(h, { maxIterations: 3 });
    h.setIdle(first, false); // last event is a tool call: turn still running
    signal(h, first);
    h.advance(CHAIN_SIGNAL_SETTLE_MS + 1_000);
    await h.service.sweep();
    expect(h.completeIdleIteration).not.toHaveBeenCalled();
    h.advance(CHAIN_SIGNAL_CLOSE_CEILING_MS);
    await h.service.sweep();
    expect(h.completeIdleIteration).toHaveBeenCalledTimes(1);
  });
});

describe('successor launch recipe', () => {
  it('carries the effort and model pins, or the model tier, of the previous iteration', async () => {
    const h = harness();
    const first = await startResearchChain(h, { maxIterations: 3 });
    h.taskStore.viewTasks().find((t) => t.id === first.id)!.launchIntent = {
      schemaVersion: 'task-launch-intent.v1', agentType: 'claude-code', effort: 'high', model: 'claude-opus-5-5',
    };
    h.finish(first);
    await h.service.sweep();
    expect(h.prepareInputs[1]).toMatchObject({ effort: 'high', model: 'claude-opus-5-5', agentType: 'claude-code' });
    const second = h.service.findTip(first.chain!.chainId)!;
    h.taskStore.viewTasks().find((t) => t.id === second.id)!.launchIntent = {
      schemaVersion: 'task-launch-intent.v1', agentType: 'claude-code', modelTier: 'small', effort: 'low', model: 'x',
    };
    h.finish(second);
    await h.service.sweep();
    // A tier replaces raw pins (they cannot be combined).
    expect(h.prepareInputs[2]).not.toHaveProperty('effort');
    expect(h.prepareInputs[2]).not.toHaveProperty('model');
    expect(h.launches[2].opts).toMatchObject({ modelTier: 'small' });
  });

  it('reads a non-project playbook from its own scope, not the source checkout', async () => {
    const h = harness();
    const result = await h.service.startChain({
      cwd: '/repo', playbookPath: 'plugin-book.md', scope: 'plugin', parameterValues: {}, spec: { maxIterations: 2 }, launchSource: 'cli',
    });
    h.taskStore.viewTasks().find((t) => t.id === result.task.id)!.playbookSource = {
      id: 'plugin-book.md', scope: 'plugin', sourceCwd: '/plugin/playbooks', sourceDigest: 'd',
    };
    h.finish(result.task);
    await h.service.sweep();
    expect(h.prepareInputs[1]).toMatchObject({ scope: 'plugin', playbookSourceCwd: '/repo', playbookPath: 'plugin-book.md' });
  });
});

describe('launch errors that only hold a chain', () => {
  const holds: Array<[string, () => Error]> = [
    ['SAFE MODE', () => new AutomationKillSwitchError('safe_mode')],
    ['project automation pause', () => new AutomationKillSwitchError('project_automation')],
    ['drain mode', () => Object.create(DrainModeError.prototype) as Error],
    ['host load', () => Object.create(HostLoadAdmissionError.prototype) as Error],
    ['quota headroom', () => Object.create(QuotaHeadroomAdmissionError.prototype) as Error],
    ['spawn burst', () => Object.create(SpawnBurstLimitError.prototype) as Error],
    ['pending queue full', () => Object.create(PendingQueueFullError.prototype) as Error],
  ];
  it.each(holds)('%s is retried without counting toward launch_failed', async (_label, makeError) => {
    let calls = 0;
    // eslint-disable-next-line prefer-const
    let h: ReturnType<typeof harness>;
    h = harness({
      launchImpl: async (o, s) => {
        calls++;
        if (calls > 1) throw makeError();
        const task = h.taskStore.createTask({ prompt: o.prompt, cwd: o.cwd, playbookSource: o.playbookSource, ...(s?.chain ? { chain: s.chain } : {}) });
        h.taskStore.startTask(task.id);
        h.taskStore.addSession(task.id, { tmuxSession: `kookr-${task.id}`, agentType: 'claude-code', cwd: o.cwd, createdAt: new Date(Date.now()) });
        return { task: h.taskStore.getTask(task.id)!, queued: false } as LaunchResult;
      },
    });
    const first = await startResearchChain(h, { maxIterations: 5 });
    h.finish(first);
    for (let i = 0; i < 6; i++) await h.service.sweep();
    expect(h.service.findTip(first.chain!.chainId)!.chain!.ended).toBeUndefined();
    expect(calls).toBe(7);
  });

  it('logs a long hold once per interval, at once when its reason changes, and afresh after a launch', async () => {
    let hold: 'safe_mode' | 'project_automation' | undefined;
    const logger = { info: vi.fn(), warn: vi.fn() };
    // eslint-disable-next-line prefer-const
    let h: ReturnType<typeof harness>;
    h = harness({
      logger,
      launchImpl: async (o, s) => {
        if (hold) throw new AutomationKillSwitchError(hold);
        const task = h.taskStore.createTask({ prompt: o.prompt, cwd: o.cwd, parentTaskId: o.parentTaskId, playbookSource: o.playbookSource, ...(s?.chain ? { chain: s.chain } : {}) });
        h.taskStore.startTask(task.id);
        h.taskStore.addSession(task.id, { tmuxSession: `kookr-${task.id}`, agentType: 'claude-code', cwd: o.cwd, createdAt: new Date(Date.now()) });
        return { task: h.taskStore.getTask(task.id)!, queued: false } as LaunchResult;
      },
    });
    const heldLines = () => logger.info.mock.calls.map(([msg]) => String(msg)).filter((msg) => msg.includes('next iteration held'));
    const first = await startResearchChain(h, { maxIterations: 5 });
    h.finish(first);

    hold = 'safe_mode';
    for (let i = 0; i < 10; i++) {
      await h.service.sweep();
      h.advance(15_000);
    }
    expect(heldLines()).toHaveLength(1);
    expect(heldLines()[0]).toContain('SAFE MODE');

    h.advance(CHAIN_HELD_LOG_INTERVAL_MS);
    await h.service.sweep();
    expect(heldLines()).toHaveLength(2);
    expect(heldLines()[1]).toContain('held on 9 more checks since the last report');

    hold = 'project_automation';
    await h.service.sweep();
    expect(heldLines()).toHaveLength(3);
    expect(heldLines()[2]).toContain('Project automation paused');

    hold = undefined;
    await h.service.sweep();
    const second = h.service.findTip(first.chain!.chainId)!;
    expect(second.chain!.iteration).toBe(2);
    // Shorter than the log interval, so only the reset on launch makes the next hold log at once.
    h.finish(second, 3 * 60_000);
    hold = 'project_automation';
    await h.service.sweep();
    expect(heldLines()).toHaveLength(4);
    expect(heldLines()[3]).not.toContain('more checks');
  });

  it('logs the next hold at once after the chain adopts a successor that already exists', async () => {
    // A sweep lists the tips first, then advances them one by one. For the
    // adopt path to run, the successor must appear in between, so chain A's
    // held launch creates chain B's iteration 2 just before B is advanced
    // (the sweep visits chains in creation order; the launch assertion below
    // fails if it does not).
    const logger = { info: vi.fn(), warn: vi.fn() };
    let hold = false;
    let createForChain: { chain: NonNullable<Task['chain']>; parentTaskId: string } | undefined;
    // eslint-disable-next-line prefer-const
    let h: ReturnType<typeof harness>;
    const createRunning = (o: Pick<LaunchOpts, 'prompt' | 'cwd' | 'parentTaskId' | 'playbookSource'>, chain: NonNullable<Task['chain']>) => {
      const task = h.taskStore.createTask({ prompt: o.prompt, cwd: o.cwd, parentTaskId: o.parentTaskId, playbookSource: o.playbookSource, chain });
      h.taskStore.startTask(task.id);
      h.taskStore.addSession(task.id, { tmuxSession: `kookr-${task.id}`, agentType: 'claude-code', cwd: o.cwd, createdAt: new Date(Date.now()) });
      return h.taskStore.getTask(task.id)!;
    };
    h = harness({
      logger,
      launchImpl: async (o, s) => {
        if (createForChain) {
          createRunning({ ...o, parentTaskId: createForChain.parentTaskId }, createForChain.chain);
          createForChain = undefined;
        }
        if (hold) throw new AutomationKillSwitchError('safe_mode');
        return { task: createRunning(o, s!.chain!), queued: false } as LaunchResult;
      },
    });
    const heldLinesFor = (chainId: string) => logger.info.mock.calls.map(([msg]) => String(msg))
      .filter((msg) => msg.includes(`chain ${chainId}: next iteration held`));
    const firstA = await startResearchChain(h, { maxIterations: 5 });
    const firstB = await startResearchChain(h, { maxIterations: 5 });
    h.finish(firstA);
    h.finish(firstB, 0);

    hold = true;
    await h.service.sweep();
    expect(heldLinesFor(firstB.chain!.chainId)).toHaveLength(1);

    const launchesBefore = h.launches.length;
    createForChain = { chain: { ...firstB.chain!, iteration: 2 }, parentTaskId: firstB.id };
    await h.service.sweep();
    const secondB = h.service.findTip(firstB.chain!.chainId)!;
    expect(secondB.chain!.iteration).toBe(2);
    expect(h.taskStore.getTask(firstB.id)!.chain!.successorTaskId).toBe(secondB.id);
    expect(h.launches.slice(launchesBefore).map((l) => l.server?.chain?.chainId)).toEqual([firstA.chain!.chainId]);

    // Shorter than the log interval, so only the reset on adoption makes this hold log at once.
    h.finish(secondB, 3 * 60_000);
    await h.service.sweep();
    expect(heldLinesFor(firstB.chain!.chainId)).toHaveLength(2);
    expect(heldLinesFor(firstB.chain!.chainId)[1]).not.toContain('more checks');
  });

  it('forgets a held chain once it ends', async () => {
    // An ended chain is never held again, so the reset in endChain only frees
    // memory; the private map is the one place that shows it.
    let calls = 0;
    // eslint-disable-next-line prefer-const
    let h: ReturnType<typeof harness>;
    h = harness({
      launchImpl: async (o, s) => {
        if (++calls > 1) throw new AutomationKillSwitchError('safe_mode');
        const task = h.taskStore.createTask({ prompt: o.prompt, cwd: o.cwd, playbookSource: o.playbookSource, ...(s?.chain ? { chain: s.chain } : {}) });
        h.taskStore.startTask(task.id);
        h.taskStore.addSession(task.id, { tmuxSession: `kookr-${task.id}`, agentType: 'claude-code', cwd: o.cwd, createdAt: new Date(Date.now()) });
        return { task: h.taskStore.getTask(task.id)!, queued: false } as LaunchResult;
      },
    });
    const heldLog = (h.service as unknown as { heldLog: Map<string, unknown> }).heldLog;
    const first = await startResearchChain(h, { maxIterations: 5 });
    const chainId = first.chain!.chainId;
    h.finish(first);
    await h.service.sweep();
    expect(heldLog.has(chainId)).toBe(true);

    await h.service.stopChain(first.id, 'operator');
    await h.service.sweep();
    expect(h.service.findTip(chainId)!.chain!.ended?.reason).toBe('stopped');
    expect(heldLog.has(chainId)).toBe(false);
  });

  it('resets the failure count after a successful launch', async () => {
    const plan = ['ok', 'fail', 'fail', 'ok', 'fail', 'fail', 'ok'];
    let call = 0;
    // eslint-disable-next-line prefer-const
    let h: ReturnType<typeof harness>;
    h = harness({
      launchImpl: async (o, s) => {
        const step = plan[call++] ?? 'ok';
        if (step === 'fail') throw new Error('transient');
        const task = h.taskStore.createTask({ prompt: o.prompt, cwd: o.cwd, parentTaskId: o.parentTaskId, playbookSource: o.playbookSource, ...(s?.chain ? { chain: s.chain } : {}) });
        h.taskStore.startTask(task.id);
        h.taskStore.addSession(task.id, { tmuxSession: `kookr-${task.id}`, agentType: 'claude-code', cwd: o.cwd, createdAt: new Date(Date.now()) });
        return { task: h.taskStore.getTask(task.id)!, queued: false } as LaunchResult;
      },
    });
    const first = await startResearchChain(h, { maxIterations: 5 });
    h.finish(first);
    for (let i = 0; i < 3; i++) await h.service.sweep(); // fail, fail, ok
    const second = h.service.findTip(first.chain!.chainId)!;
    expect(second.chain!.iteration).toBe(2);
    h.finish(second);
    for (let i = 0; i < 3; i++) await h.service.sweep(); // fail, fail, ok — would end if the count carried over
    expect(h.service.findTip(first.chain!.chainId)!.chain).toMatchObject({ iteration: 3 });
    expect(h.service.findTip(first.chain!.chainId)!.chain!.ended).toBeUndefined();
  });

  it('does not double-count a launch that created the task and then threw', async () => {
    let calls = 0;
    // eslint-disable-next-line prefer-const
    let h: ReturnType<typeof harness>;
    h = harness({
      launchImpl: async (o, s) => {
        calls++;
        const task = h.taskStore.createTask({ prompt: o.prompt, cwd: o.cwd, parentTaskId: o.parentTaskId, playbookSource: o.playbookSource, ...(s?.chain ? { chain: s.chain } : {}) });
        if (calls > 1) {
          // The real launcher marks a task whose session never started terminal.
          h.taskStore.terminateTask(task.id, { reason: 'unknown' });
          throw new Error('agent failed to boot');
        }
        h.taskStore.startTask(task.id);
        h.taskStore.addSession(task.id, { tmuxSession: `kookr-${task.id}`, agentType: 'claude-code', cwd: o.cwd, createdAt: new Date(Date.now()) });
        return { task: h.taskStore.getTask(task.id)!, queued: false } as LaunchResult;
      },
    });
    const first = await startResearchChain(h, { maxIterations: 10 });
    h.finish(first);
    for (let i = 0; i < 6; i++) await h.service.sweep();
    const members = h.chainTasks(first.chain!.chainId);
    // Each stillborn task counts once (as never started); the third in a row ends the chain.
    expect(members.map((t) => t.chain!.iteration)).toEqual([1, 2, 3, 4]);
    expect(members[0].chain!.successorTaskId).toBe(members[1].id);
    expect(members[3].chain!.ended?.reason).toBe('launch_failed');
  });
});

describe('idle backstop races', () => {
  it('skips the close when the agent signals during the dirty-worktree check', async () => {
    const h = harness();
    const first = await startResearchChain(h, { maxIterations: 3 });
    h.setIdle(first, true);
    await h.service.sweep();
    h.advance(CHAIN_IDLE_COMPLETE_MS + 1_000);
    h.completeIdleIteration.mockImplementationOnce(async (_task: Task, _how: 'signalled' | 'idle', stillValid: () => boolean) => {
      h.taskStore.viewTasks().find((t) => t.id === first.id)!.pendingSignal = {
        kind: 'completion_ready', raisedAt: new Date(Date.now()).toISOString(),
      } as Task['pendingSignal'];
      return stillValid();
    });
    await h.service.sweep();
    expect(h.taskStore.getTask(first.id)!.status).toBe('inProgress');
  });
});

describe('documented thresholds', () => {
  it('match the values the docs quote', () => {
    expect(CHAIN_IDLE_COMPLETE_MS).toBe(5 * 60_000);
    expect(CHAIN_SIGNAL_SETTLE_MS).toBe(30_000);
    expect(CHAIN_SIGNAL_CLOSE_CEILING_MS).toBe(10 * 60_000);
  });

  it('does not close a signalled tip 29 s after the signal, does at 31 s', async () => {
    const h = harness();
    const first = await startResearchChain(h, { maxIterations: 3 });
    h.advance(30 * 60_000);
    h.setIdle(first, true);
    h.taskStore.viewTasks().find((t) => t.id === first.id)!.pendingSignal = {
      kind: 'completion_ready', raisedAt: new Date(Date.now()).toISOString(),
    } as Task['pendingSignal'];
    h.advance(29_000);
    await h.service.sweep();
    expect(h.completeIdleIteration).not.toHaveBeenCalled();
    h.advance(2_000);
    await h.service.sweep();
    expect(h.completeIdleIteration).toHaveBeenCalledTimes(1);
  });
});

describe('review fixes', () => {
  it('never re-sends a recorded projectId as an explicit prepare input (cross-repo playbooks)', async () => {
    const h = harness();
    const first = await startResearchChain(h, { maxIterations: 3 });
    h.taskStore.viewTasks().find((t) => t.id === first.id)!.projectId = 'github.com/other/repo';
    h.finish(first);
    await h.service.sweep();
    expect(h.prepareInputs[1]).not.toHaveProperty('projectId');
  });

  it('carries a stop request even when the successor was created but failed to launch', async () => {
    let calls = 0;
    // eslint-disable-next-line prefer-const
    let h: ReturnType<typeof harness>;
    h = harness({
      launchImpl: async (o, s) => {
        calls++;
        const task = h.taskStore.createTask({ prompt: o.prompt, cwd: o.cwd, parentTaskId: o.parentTaskId, playbookSource: o.playbookSource, ...(s?.chain ? { chain: s.chain } : {}) });
        if (calls === 2) {
          // The operator asks to stop while this launch is in flight...
          await h.service.stopChain(o.parentTaskId!, 'operator', 'enough');
          // ...and the launch then fails after creating the task.
          h.taskStore.terminateTask(task.id, { reason: 'unknown' });
          throw new Error('agent failed to boot');
        }
        h.taskStore.startTask(task.id);
        h.taskStore.addSession(task.id, { tmuxSession: `kookr-${task.id}`, agentType: 'claude-code', cwd: o.cwd, createdAt: new Date(Date.now()) });
        return { task: h.taskStore.getTask(task.id)!, queued: false } as LaunchResult;
      },
    });
    const first = await startResearchChain(h, { maxIterations: 10 });
    h.finish(first);
    await h.service.sweep();
    await h.service.sweep();
    const members = h.chainTasks(first.chain!.chainId);
    expect(members).toHaveLength(2);
    expect(members[1].chain!.ended).toMatchObject({ reason: 'stopped', detail: 'enough' });
  });
});

describe('first launch failure', () => {
  it('ends the chain when the first launch creates its task and then fails, so nothing continues in the background', async () => {
    // eslint-disable-next-line prefer-const
    let h: ReturnType<typeof harness>;
    h = harness({
      launchImpl: async (o, s) => {
        const task = h.taskStore.createTask({ prompt: o.prompt, cwd: o.cwd, playbookSource: o.playbookSource, ...(s?.chain ? { chain: s.chain } : {}) });
        h.taskStore.terminateTask(task.id, { reason: 'unknown' });
        throw new Error('agent failed to boot');
      },
    });
    await expect(startResearchChain(h, { maxIterations: 5 })).rejects.toThrow('agent failed to boot');
    for (let i = 0; i < 4; i++) await h.service.sweep();
    expect(h.launches).toHaveLength(1);
    const [only] = h.taskStore.viewTasks().filter((t) => t.chain);
    expect(only.chain!.ended).toMatchObject({ reason: 'launch_failed' });
  });
});


describe('worktree reclaim when a chain ends (issue #3908)', () => {
  it('hands the ended tip to the reclaim hook after the chain is marked ended', async () => {
    const seen: Array<{ id: string; ended: boolean }> = [];
    const h = harness({
      reclaimWorktree: async (task) => {
        seen.push({ id: task.id, ended: Boolean(h.taskStore.getTask(task.id)?.chain?.ended) });
      },
    });
    const first = await startResearchChain(h, { maxIterations: 5 });
    // The stop arrives after the tip finished: its own cleanup, run at the
    // terminal transition, saw a chain about to launch and kept the worktree.
    h.finish(first);
    await h.service.stopChain(first.id, 'operator');
    await h.service.sweep();

    expect(h.launches).toHaveLength(1);
    // The reclaim must see the chain already ended, or worktree cleanup would
    // still count the tip as a user of its cwd.
    expect(seen).toEqual([{ id: first.id, ended: true }]);
  });

  it('never reclaims while the chain goes on', async () => {
    const reclaimWorktree = vi.fn(async () => {});
    const h = harness({ reclaimWorktree });
    const first = await startResearchChain(h, { maxIterations: 3 });
    h.finish(first);
    await h.service.sweep();
    h.finish(h.service.findTip(first.chain!.chainId)!);
    await h.service.sweep();
    expect(reclaimWorktree).not.toHaveBeenCalled();

    h.finish(h.service.findTip(first.chain!.chainId)!);
    await h.service.sweep();
    expect(reclaimWorktree).toHaveBeenCalledTimes(1);
  });

  it('reclaims through the newest iteration that ran a session when the tip never started', async () => {
    const reclaimWorktree = vi.fn(async (_task: Task) => {});
    let calls = 0;
    // eslint-disable-next-line prefer-const
    let h: ReturnType<typeof harness>;
    h = harness({
      reclaimWorktree,
      launchImpl: async (o, s) => {
        calls++;
        const task = h.taskStore.createTask({ prompt: o.prompt, cwd: o.cwd, parentTaskId: o.parentTaskId, playbookSource: o.playbookSource, ...(s?.chain ? { chain: s.chain } : {}) });
        if (calls > 2) {
          h.taskStore.terminateTask(task.id, { reason: 'unknown' });
          throw new Error('agent failed to boot');
        }
        h.taskStore.startTask(task.id);
        h.taskStore.addSession(task.id, { tmuxSession: `kookr-${task.id}`, agentType: 'claude-code', cwd: o.cwd, createdAt: new Date(Date.now()) });
        return { task: h.taskStore.getTask(task.id)!, queued: false } as LaunchResult;
      },
    });
    const first = await startResearchChain(h, { maxIterations: 10 });
    h.finish(first);
    await h.service.sweep();
    h.finish(h.service.findTip(first.chain!.chainId)!);
    for (let i = 0; i < 6; i++) await h.service.sweep();

    const members = h.chainTasks(first.chain!.chainId);
    expect(members.map((t) => t.sessions.length)).toEqual([1, 1, 0, 0, 0]);
    expect(members[4].chain!.ended?.reason).toBe('launch_failed');
    // Iterations 3-5 never had a session. Iteration 2 is the newest that did:
    // its session carries the worktree's current commit, which removal checks
    // HEAD against, while iteration 1's recorded commit is stale.
    expect(reclaimWorktree.mock.calls.map(([task]) => task.id)).toEqual([members[1].id]);
  });

  it('logs a failed reclaim without breaking the sweep', async () => {
    const warn = vi.fn();
    const h = harness({
      logger: { info: () => {}, warn },
      reclaimWorktree: async () => { throw new Error('disk on fire'); },
    });
    const first = await startResearchChain(h, { maxIterations: 1 });
    h.finish(first);
    await h.service.sweep();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('disk on fire')));
    expect(h.service.findTip(first.chain!.chainId)!.chain!.ended?.reason).toBe('iterations_reached');
  });
});

describe('prior chain asks in successor preamble (D5-F2)', () => {
  it('includes earlier announced asks with overdue pending marked expired, and excludes system/other/unannounced/failed asks', async () => {
    const asks: AskRecord[] = [];
    const h = harness({ listAsks: () => asks });
    const first = await startResearchChain(h, { maxIterations: 3 });
    expect(h.launches[0].opts.prompt).not.toContain('Earlier questions in this chain');

    const baseNow = h.nowMs();
    const mkAsk = (over: Partial<AskRecord>): AskRecord => ({
      id: 'aaaaaaaaaaaa',
      taskId: first.id,
      question: 'Default?',
      options: ['Yes', 'No'],
      allowText: true,
      state: 'pending',
      createdAt: baseNow,
      expiresAt: baseNow + 10 * HOUR,
      nonce: 'n',
      announcedAt: baseNow,
      ...over,
    });

    asks.push(
      mkAsk({
        id: '222222222222',
        question: 'Open question?',
        state: 'pending',
        createdAt: baseNow + 2_000,
        expiresAt: baseNow + 10 * HOUR,
      }),
      mkAsk({
        id: '111111111111',
        question: 'Answered option?',
        state: 'answered',
        resolution: 'answered',
        createdAt: baseNow + 1_000,
        answer: { kind: 'option', index: 0, label: 'Ship' },
      }),
      mkAsk({
        id: '333333333333',
        question: 'Overdue open?',
        state: 'pending',
        createdAt: baseNow + 3_000,
        expiresAt: baseNow + 10 * 60_000, // expires before finish(first) advances 30 min
      }),
      mkAsk({
        id: '444444444444',
        question: 'System ask?',
        system: 'interrupted-tasks',
        state: 'pending',
      }),
      mkAsk({
        id: '555555555555',
        taskId: 'other-chain-task',
        question: 'Other chain?',
        state: 'answered',
        answer: { kind: 'text', text: 'nope' },
      }),
      mkAsk({
        id: '666666666666',
        question: 'Never announced?',
        announcedAt: undefined,
        delivery: undefined,
        state: 'pending',
      }),
      mkAsk({
        id: '777777777777',
        question: 'Delivery failed?',
        state: 'cancelled',
        resolution: 'delivery_failed',
      }),
    );

    h.finish(first);
    await h.service.sweep();
    const prompt = h.launches[1].opts.prompt;
    expect(prompt).toContain('### Earlier questions in this chain');
    const ansIdx = prompt.indexOf('[iter 1] Q: Answered option? -> A: Ship');
    const openIdx = prompt.indexOf('[iter 1] [open — withdraw with: kookr ask cancel 222222222222] Q: Open question?');
    const expIdx = prompt.indexOf('[iter 1] [expired] Q: Overdue open?');
    expect(ansIdx).toBeGreaterThan(-1);
    expect(openIdx).toBeGreaterThan(ansIdx);
    expect(expIdx).toBeGreaterThan(openIdx);
    expect(prompt).not.toContain('System ask?');
    expect(prompt).not.toContain('Other chain?');
    expect(prompt).not.toContain('Never announced?');
    expect(prompt).not.toContain('Delivery failed?');
  });
});
