import { describe, expect, it } from 'vitest';

import { DEFAULT_FREEZE_BREAKER_THRESHOLDS, type FreezeBreakerSample, type FreezeProcess } from '../core/host-freeze-breaker.js';
import {
  HostFreezeBreakerService,
  readHostFreezeBreakerConfigFromEnv,
  subtreePids,
  type FreezeIncidentRecord,
  type FreezeSendOutcome,
  type HostFreezeBreakerConfig,
} from './host-freeze-breaker-service.js';

function sample(atMs: number, stalledForMs: number): FreezeBreakerSample {
  return {
    atMs,
    cpuCount: 24,
    load1: 29.74,
    cpuPsi: { someAvg10: 57, fullAvg10: 0 },
    memoryPsi: { someAvg10: 0, fullAvg10: 0 },
    ioPsi: { someAvg10: 0, fullAvg10: 0 },
    memTotalKb: 47_000_000,
    memAvailableKb: 34_000_000,
    swapTotalKb: 25_000_000,
    swapFreeKb: 15_000_000,
    swapInPagesPerSec: 0,
    eventLoopLagMs: 30,
    gpu: { lastLatencyMs: 150, stalled: stalledForMs > 0, stalledForMs, stalledProbes: stalledForMs > 0 ? 3 : 0, vramUsedMib: 20_749, vramTotalMib: 24_576 },
  };
}

function p(pid: number, ppid: number, comm: string, over: Partial<FreezeProcess> = {}): FreezeProcess {
  return {
    pid, ppid, comm, command: comm, startedAtMs: 1, startTicks: pid * 10, taskId: 'task-a', cpuTicksDelta: 0, rssKb: 1_000, usesGpu: false, ...over,
  };
}

/** Server 50 (with its own nvidia-smi 51); dtach 100 → agy 101 → bash 102 → python 103 → llama-server 104. */
function table(): FreezeProcess[] {
  return [
    p(50, 1, 'node', { taskId: 'task-a', command: 'node dist/server/start.js' }),
    p(51, 50, 'nvidia-smi', { taskId: 'task-a', usesGpu: true, cpuTicksDelta: 500 }),
    p(100, 1, 'dtach'),
    p(101, 100, 'agy', { cpuTicksDelta: 10 }),
    p(102, 101, 'bash', { command: 'bash -c python tools/run_pareto_3ctx.py' }),
    p(103, 102, 'python', { command: 'python tools/run_pareto_3ctx.py --label c2s1' }),
    p(104, 103, 'llama-server', { command: 'llama-server -t 12', usesGpu: true, cpuTicksDelta: 0, rssKb: 3_000_000 }),
    p(110, 101, 'bash', { command: 'bash -c node shoot.mjs' }),
    p(111, 110, 'chrome', { command: 'chrome --type=gpu-process', usesGpu: true, cpuTicksDelta: 32, rssKb: 660_000 }),
    p(300, 1, 'tsc', { taskId: null, cpuTicksDelta: 345 }),
  ];
}

function harness(mode: HostFreezeBreakerConfig['mode'], over: {
  rows?: FreezeProcess[];
  readStartTicks?: (pid: number) => number | null;
  sendOutcomes?: FreezeSendOutcome[];
  diesOnTerm?: boolean;
} = {}) {
  let now = 1_000_000;
  let stalledForMs = 0;
  const rows = over.rows ?? table();
  const alive = new Set(rows.map((r) => r.pid));
  const signals: Array<[number, string]> = [];
  const sent: Array<[string, string]> = [];
  const incidents: FreezeIncidentRecord[] = [];
  const outcomes = [...(over.sendOutcomes ?? [])];
  let scans = 0;
  const config: HostFreezeBreakerConfig = {
    mode,
    intervalMs: 2_000,
    thresholds: DEFAULT_FREEZE_BREAKER_THRESHOLDS,
    cooldownMs: 120_000,
    killGraceMs: 5_000,
    scanWindowMs: 1_000,
    protectPattern: null,
    incidentLogPath: '/data/freeze-breaker-incidents.jsonl',
  };
  const service = new HostFreezeBreakerService({
    getConfig: () => config,
    sampler: { sample: () => sample(now, stalledForMs) },
    scanProcesses: async () => { scans += 1; return rows; },
    listActiveTasks: () => [{ taskId: 'task-a', sessionId: 'kookr-640fc39e' }],
    getSessionRootPid: async () => 100,
    sendLine: async (sessionId, text) => { sent.push([sessionId, text]); return outcomes.shift() ?? 'sent'; },
    readStartTicks: over.readStartTicks ?? ((pid) => (alive.has(pid) ? pid * 10 : null)),
    signal: (pid, sig) => {
      signals.push([pid, sig]);
      if (sig === 'SIGKILL' || over.diesOnTerm) alive.delete(pid);
    },
    appendIncident: (_path, record) => { incidents.push(record); },
    selfPid: 50,
    nowMs: () => now,
    sleep: async (ms) => { now += ms; },
    logger: { info: () => {}, warn: () => {} },
    newId: () => `inc-${incidents.length + 1}`,
  });
  return {
    service, signals, sent, incidents,
    get scans() { return scans; },
    stall: (ms: number) => { stalledForMs = ms; },
    advance: (ms: number) => { now += ms; },
  };
}

describe('HostFreezeBreakerService', () => {
  it('does nothing while the GPU answers, however busy the CPU is', async () => {
    const h = harness('enforce');
    await h.service.tick();
    expect(h.scans).toBe(0);
    expect(h.incidents).toEqual([]);
  });

  it('in observe mode records the job it would stop and touches nothing', async () => {
    const h = harness('observe');
    h.stall(34_000);
    await h.service.tick();
    expect(h.signals).toEqual([]);
    expect(h.sent).toEqual([]);
    expect(h.incidents).toHaveLength(1);
    expect(h.incidents[0]).toMatchObject({
      action: 'would_kill',
      trips: ['gpu_channel_stall'],
      offender: { taskId: 'task-a', rootPid: 102, pidCount: 3, usesGpu: true },
    });
    expect(h.incidents[0]!.gpuCandidates.map((c) => c.rootPid)).toEqual([102, 110]);
  });

  it('in enforce mode stops only the job (never the agent, session root, server or its nvidia-smi) and tells the task', async () => {
    const h = harness('enforce');
    h.stall(34_000);
    await h.service.tick();
    const termed = h.signals.filter(([, s]) => s === 'SIGTERM').map(([pid]) => pid).sort();
    const killed = h.signals.filter(([, s]) => s === 'SIGKILL').map(([pid]) => pid).sort();
    expect(termed).toEqual([102, 103, 104]);
    expect(killed).toEqual([102, 103, 104]); // ignored SIGTERM through the grace period
    for (const pid of [50, 51, 100, 101, 300]) expect(h.signals.map(([x]) => x)).not.toContain(pid);
    expect(h.incidents[0]!.action).toBe('killed');
    expect(h.sent).toHaveLength(1);
    const [sessionId, text] = h.sent[0]!;
    expect(sessionId).toBe('kookr-640fc39e');
    expect(text).toContain('pid 102');
    expect(text).toContain('nvidia-smi unresponsive for 34s (limit 20s)');
    expect(text).toContain('not a Kookr task'); // tsc is reported as competition
  });

  it('never signals a protected, untagged or other-task descendant of the job it stops', async () => {
    const rows = [
      ...table(),
      p(105, 102, 'node', { command: 'node /x/node_modules/.bin/chrome-devtools-mcp' }),
      p(106, 103, 'python', { taskId: null }),
      p(107, 103, 'python', { taskId: 'task-b' }),
      p(108, 103, 'pipewire'),
      p(109, 103, 'codex'),
    ];
    const h = harness('enforce', { rows });
    h.stall(34_000);
    await h.service.tick();
    const touched = new Set(h.signals.map(([pid]) => pid));
    expect([...touched].sort()).toEqual([102, 103, 104]);
    expect(h.incidents[0]!.offender!.pidCount).toBe(3);
  });

  it('skips a descendant whose pid was reused, still stopping the rest of the job', async () => {
    const h = harness('enforce', { readStartTicks: (pid) => (pid === 103 ? 999_999 : pid * 10) });
    h.stall(34_000);
    await h.service.tick();
    expect([...new Set(h.signals.map(([pid]) => pid))].sort()).toEqual([102, 104]);
  });

  it('says SIGTERM alone when the job exited within the grace period', async () => {
    const h = harness('enforce', { diesOnTerm: true });
    h.stall(34_000);
    await h.service.tick();
    expect(h.sent[0]![1]).toContain('SIGTERM)');
    expect(h.sent[0]![1]).not.toContain('SIGKILL');
  });

  it('skips SIGKILL for processes that exited on SIGTERM', async () => {
    const h = harness('enforce', { diesOnTerm: true });
    h.stall(34_000);
    await h.service.tick();
    expect(h.signals.filter(([, s]) => s === 'SIGKILL')).toEqual([]);
  });

  it('does not signal anything when the job root pid now belongs to another process', async () => {
    const h = harness('enforce', { readStartTicks: (pid) => (pid === 102 ? 999_999 : pid * 10) });
    h.stall(34_000);
    await h.service.tick();
    expect(h.signals).toEqual([]);
    expect(h.incidents[0]!.action).toBe('skipped_pid_reused');
    expect(h.sent).toEqual([]);
  });

  it('kills nothing when no running task owns a GPU job', async () => {
    const rows = table().map((r) => (r.pid >= 102 && r.pid <= 111 ? { ...r, taskId: null } : r));
    const h = harness('enforce', { rows });
    h.stall(34_000);
    await h.service.tick();
    expect(h.signals).toEqual([]);
    expect(h.incidents[0]).toMatchObject({ action: 'no_offender', offender: null });
  });

  it('waits out the cooldown before judging a new incident', async () => {
    const h = harness('observe');
    h.stall(34_000);
    await h.service.tick();
    h.stall(0);
    h.advance(60_000);
    await h.service.tick();
    h.stall(34_000);
    await h.service.tick();
    expect(h.scans).toBe(1);
    h.advance(61_000);
    await h.service.tick();
    expect(h.scans).toBe(2);
  });

  it('stops one job per stall: a stall outlasting the cooldown does not claim a second job', async () => {
    const h = harness('enforce');
    h.stall(34_000);
    await h.service.tick();
    expect(h.incidents).toHaveLength(1);
    const signalled = h.signals.length;
    h.advance(130_000);
    h.stall(164_000);
    await h.service.tick();
    expect(h.incidents).toHaveLength(1);
    expect(h.signals).toHaveLength(signalled);
    // The GPU answers again, then stalls anew: that is a new incident.
    h.stall(0);
    await h.service.tick();
    h.stall(25_000);
    await h.service.tick();
    expect(h.incidents).toHaveLength(2);
  });

  it('retries feedback the agent refused (dialog open) and drops an ambiguous failure', async () => {
    const h = harness('enforce', { sendOutcomes: ['refused', 'sent'] });
    h.stall(34_000);
    await h.service.tick();
    expect(h.sent).toHaveLength(1);
    h.stall(0);
    await h.service.tick();
    expect(h.sent).toHaveLength(2);
    await h.service.tick();
    expect(h.sent).toHaveLength(2);

    const f = harness('enforce', { sendOutcomes: ['failed'] });
    f.stall(34_000);
    await f.service.tick();
    f.stall(0);
    await f.service.tick();
    expect(f.sent).toHaveLength(1);
  });
});

describe('readHostFreezeBreakerConfigFromEnv', () => {
  it('defaults to enforce on Linux and is off elsewhere', () => {
    expect(readHostFreezeBreakerConfigFromEnv({}, '/x', 'linux').mode).toBe('enforce');
    expect(readHostFreezeBreakerConfigFromEnv({ KOOKR_FREEZE_BREAKER: 'observe' }, '/x', 'linux').mode).toBe('observe');
    expect(readHostFreezeBreakerConfigFromEnv({ KOOKR_FREEZE_BREAKER: 'enforce' }, '/x', 'darwin').mode).toBe('off');
  });

  it('reads mode and thresholds, ignoring invalid numbers', () => {
    const c = readHostFreezeBreakerConfigFromEnv({
      KOOKR_FREEZE_BREAKER: 'Enforce',
      KOOKR_FREEZE_BREAKER_GPU_STALL_MS: '30000',
      KOOKR_FREEZE_BREAKER_VRAM_HEADROOM_MIB: 'lots',
      KOOKR_FREEZE_BREAKER_MEMORY_FULL_PCT: '0',
    }, '/x', 'linux');
    expect(c.mode).toBe('enforce');
    expect(c.thresholds.gpuStallTripMs).toBe(30_000);
    expect(c.thresholds.vramHeadroomMib).toBe(DEFAULT_FREEZE_BREAKER_THRESHOLDS.vramHeadroomMib);
    expect(c.thresholds.memoryFullPct).toBe(0);
    expect(readHostFreezeBreakerConfigFromEnv({ KOOKR_FREEZE_BREAKER: 'off' }, '/x', 'linux').mode).toBe('off');
  });

  it('protects everything when the protect pattern does not compile', () => {
    const c = readHostFreezeBreakerConfigFromEnv({ KOOKR_FREEZE_BREAKER_PROTECT: '([' }, '/x', 'linux');
    expect(c.protectPattern!.test('anything')).toBe(true);
  });
});

describe('subtreePids', () => {
  it('collects a root and all its descendants', () => {
    expect(subtreePids(102, table()).sort()).toEqual([102, 103, 104]);
  });
});
