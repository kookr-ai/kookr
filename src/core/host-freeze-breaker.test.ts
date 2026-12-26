import { describe, expect, it } from 'vitest';

import {
  AGENT_HELPER_PATTERN,
  DEFAULT_FREEZE_BREAKER_THRESHOLDS as T,
  MAX_FEEDBACK_CHARS,
  evaluateFreezeSample,
  formatFreezeFeedback,
  groupWorkloads,
  initialSustainState,
  parseLoad1,
  parsePsi,
  parsePswpin,
  selectOffender,
  type FreezeBreakerSample,
  type FreezeProcess,
  type GpuProbeState,
} from './host-freeze-breaker.js';

const healthyGpu: GpuProbeState = {
  lastLatencyMs: 150,
  stalled: false,
  stalledForMs: 0,
  stalledProbes: 0,
  vramUsedMib: 3_052,
  vramTotalMib: 24_576,
};

/** The host at 21:29 on 2026-12-26, a busy hour with no freeze (values read live). */
function busyButHealthy(atMs: number, over: Partial<FreezeBreakerSample> = {}): FreezeBreakerSample {
  return {
    atMs,
    cpuCount: 24,
    load1: 28.96,
    cpuPsi: { someAvg10: 57.41, fullAvg10: 0 },
    memoryPsi: { someAvg10: 0.04, fullAvg10: 0.03 },
    ioPsi: { someAvg10: 0.01, fullAvg10: 0 },
    memTotalKb: 47_000_000,
    memAvailableKb: 34_600_000,
    swapTotalKb: 25_165_824,
    swapFreeKb: 15_204_352,
    swapInPagesPerSec: 0,
    eventLoopLagMs: 40,
    gpu: healthyGpu,
    ...over,
  };
}

const MAX_GAP = 6_000;

function run(samples: FreezeBreakerSample[]) {
  let state = initialSustainState();
  const evaluations = samples.map((s) => {
    const r = evaluateFreezeSample(s, state, T, MAX_GAP);
    state = r.state;
    return r.evaluation;
  });
  return evaluations;
}

describe('parsers', () => {
  it('reads PSI some/full avg10', () => {
    const text = 'some avg10=57.41 avg60=39.32 avg300=19.71 total=57567755952\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n';
    expect(parsePsi(text)).toEqual({ someAvg10: 57.41, fullAvg10: 0 });
  });

  it('accepts a PSI file without a full line (cpu on older kernels) and rejects garbage', () => {
    expect(parsePsi('some avg10=3.10 avg60=1 avg300=0 total=1\n')).toEqual({ someAvg10: 3.1, fullAvg10: null });
    expect(parsePsi('nonsense')).toBeNull();
  });

  it('reads load1 and pswpin', () => {
    expect(parseLoad1('29.74 20.01 18.00 5/2000 12345\n')).toBe(29.74);
    expect(parseLoad1('')).toBeNull();
    expect(parsePswpin('pgpgin 1\npswpin 4242\npswpout 7\n')).toBe(4242);
    expect(parsePswpin('pgpgin 1\n')).toBeNull();
  });
});

describe('evaluateFreezeSample', () => {
  it('does not trip on the CPU load of a busy freeze-free hour (load 29 on 24 CPUs, cpu PSI 57%)', () => {
    const evals = run([0, 2_000, 4_000, 30_000].map((t, i) => busyButHealthy(t + i)));
    for (const e of evals) {
      expect(e.trips).toEqual([]);
      expect(e.warnings).toEqual([]);
    }
  });

  it('reports a saturated CPU as a warning only, never as a trip', () => {
    const evals = run(
      [0, 2_000, 4_000, 6_000, 8_000, 10_000, 12_000].map((t) =>
        busyButHealthy(t, { load1: 60, cpuPsi: { someAvg10: 99, fullAvg10: 0 }, eventLoopLagMs: 5_000 })),
    );
    const last = evals.at(-1)!;
    expect(last.trips).toEqual([]);
    expect(last.warnings).toEqual(['cpu_saturated', 'event_loop_lag']);
  });

  it('ignores an nvidia-smi stall shorter than the trip window (the hourly background timeouts)', () => {
    const [e] = run([busyButHealthy(0, { gpu: { ...healthyGpu, stalled: true, stalledForMs: 12_000, stalledProbes: 1 } })]);
    expect(e!.trips).toEqual([]);
  });

  it('trips on a sustained GPU channel stall like the 34 s one at 21:10:56', () => {
    const [e] = run([busyButHealthy(0, {
      load1: 29.74,
      gpu: { ...healthyGpu, stalled: true, stalledForMs: 34_000, stalledProbes: 3, vramUsedMib: null, vramTotalMib: null },
    })]);
    expect(e!.trips).toEqual(['gpu_channel_stall']);
    expect(e!.measurements[0]).toEqual({ signal: 'nvidia-smi unresponsive for', observed: 34, limit: 20, unit: 's' });
  });

  it('trips on VRAM near the spill line only once it has held for the sustain window', () => {
    const hot = { ...healthyGpu, vramUsedMib: 24_200, vramTotalMib: 24_576 };
    const evals = run([0, 2_000, 4_000, 6_000, 8_000, 10_000].map((t) => busyButHealthy(t, { gpu: hot })));
    expect(evals.slice(0, 5).every((e) => e.trips.length === 0)).toBe(true);
    expect(evals[5]!.trips).toEqual(['vram_near_spill']);
  });

  it('restarts a sustained window after a sampling gap instead of counting the unseen time', () => {
    const hot = { ...healthyGpu, vramUsedMib: 24_200, vramTotalMib: 24_576 };
    // 0 and 2 s hot, then nothing for 20 s (server starved), then hot again.
    const evals = run([0, 2_000, 22_000, 24_000].map((t) => busyButHealthy(t, { gpu: hot })));
    expect(evals.every((e) => e.trips.length === 0)).toBe(true);
  });

  it('a calm sample in between restarts the VRAM window', () => {
    const hot = { ...healthyGpu, vramUsedMib: 24_200, vramTotalMib: 24_576 };
    const times = [0, 2_000, 4_000, 6_000, 8_000, 10_000, 12_000, 14_000];
    const steady = run(times.map((t) => busyButHealthy(t, { gpu: hot })));
    expect(steady.at(-1)!.trips).toEqual(['vram_near_spill']);
    // Same series with one calm sample at 4 s: the window restarts at 6 s.
    const broken = run(times.map((t) => busyButHealthy(t, t === 4_000 ? {} : { gpu: hot })));
    expect(broken.every((e) => e.trips.length === 0)).toBe(true);
  });

  it('trips on sustained memory thrash, and a zero threshold disables it', () => {
    const thrash = { memoryPsi: { someAvg10: 80, fullAvg10: 40 } };
    const samples = [0, 2_000, 4_000, 6_000, 8_000, 10_000].map((t) => busyButHealthy(t, thrash));
    expect(run(samples).at(-1)!.trips).toEqual(['memory_thrash']);

    let state = initialSustainState();
    let last;
    for (const s of samples) {
      const r = evaluateFreezeSample(s, state, { ...T, memoryFullPct: 0 }, MAX_GAP);
      state = r.state;
      last = r.evaluation;
    }
    expect(last!.trips).toEqual([]);
  });
});

function proc(over: Partial<FreezeProcess> & Pick<FreezeProcess, 'pid' | 'ppid'>): FreezeProcess {
  return {
    comm: 'python',
    command: 'python job.py',
    startedAtMs: 1,
    startTicks: 1,
    taskId: 'task-a',
    cpuTicksDelta: 0,
    rssKb: 1_000,
    usesGpu: false,
    ...over,
  };
}

/**
 * dtach(100) → claude(101) → bash(102) → python driver(103) → llama-server(104, GPU)
 * claude(101) → npm exec chrome-devtools-mcp(110) → chrome(111, GPU)
 * setsid job reparented to init: python(200) → 8 eval workers(201..208)
 */
function fleet(): FreezeProcess[] {
  return [
    proc({ pid: 1, ppid: 0, comm: 'init', command: '/init', taskId: null }),
    proc({ pid: 100, ppid: 1, comm: 'dtach', command: 'dtach -n sock taskset claude' }),
    proc({ pid: 101, ppid: 100, comm: 'claude', command: 'claude --dangerously-skip-permissions', cpuTicksDelta: 30 }),
    proc({ pid: 102, ppid: 101, comm: 'bash', command: 'bash -c python tools/run_pareto_3ctx.py' }),
    proc({ pid: 103, ppid: 102, comm: 'python', command: 'python tools/run_pareto_3ctx.py --label c2s1', cpuTicksDelta: 5 }),
    // Idle between requests, as during both real stalls, but holding the model.
    proc({ pid: 104, ppid: 103, comm: 'llama-server', command: 'llama-server -t 12 -c 204800', cpuTicksDelta: 0, rssKb: 3_000_000, usesGpu: true }),
    proc({ pid: 110, ppid: 101, comm: 'npm exec chrome', command: 'npm exec chrome-devtools-mcp@latest', taskId: 'task-a' }),
    proc({ pid: 111, ppid: 110, comm: 'chrome', command: '/opt/google/chrome/chrome --type=gpu-process', cpuTicksDelta: 30, rssKb: 600_000, usesGpu: true }),
    // A busy headless GPU Chrome started by a shell command of task-a.
    proc({ pid: 120, ppid: 101, comm: 'bash', command: 'bash -c node shoot.mjs' }),
    proc({ pid: 121, ppid: 120, comm: 'chrome', command: '/opt/google/chrome/chrome --type=gpu-process --use-angle=gl-egl', cpuTicksDelta: 32, rssKb: 660_000, usesGpu: true }),
    proc({ pid: 200, ppid: 1, comm: 'python', command: 'python -m src.eval_v2 --device cpu', taskId: 'task-b' }),
    ...[201, 202, 203, 204, 205, 206, 207, 208].map((pid) =>
      proc({ pid, ppid: 200, comm: 'python', command: 'python -m src.eval_v2 worker', taskId: 'task-b', cpuTicksDelta: 90, rssKb: 1_000_000 })),
    // A finished task's leftover and a process that belongs to no task.
    proc({ pid: 300, ppid: 1, comm: 'chrome', command: 'chrome --user-data-dir=/tmp/ts-voice', taskId: 'task-old', cpuTicksDelta: 500, usesGpu: true }),
    proc({ pid: 400, ppid: 1, comm: 'tsc', command: 'node tsc', taskId: null, cpuTicksDelta: 345 }),
    proc({ pid: 500, ppid: 1, comm: 'pipewire', command: 'pipewire', taskId: 'task-b', cpuTicksDelta: 10 }),
  ];
}

const isMcp = (p: Pick<FreezeProcess, 'comm' | 'command'>) => /devtools-mcp/.test(p.command);

describe('groupWorkloads', () => {
  const opts = {
    activeTaskIds: new Set(['task-a', 'task-b']),
    protectedPids: new Set([100, 101]),
    isAgentService: isMcp,
  };

  it('groups a shell command under the agent as one workload rooted at the shell', () => {
    const w = groupWorkloads(fleet(), opts).find((x) => x.rootPid === 102)!;
    expect(w.pids.sort()).toEqual([102, 103, 104]);
    expect(w.usesGpu).toBe(true);
    expect(w.taskId).toBe('task-a');
  });

  it('never includes the agent, the session root, an MCP server, an audio daemon, or other tasks', () => {
    const all = groupWorkloads(fleet(), opts).flatMap((w) => w.pids);
    for (const pid of [1, 100, 101, 110, 300, 400, 500]) expect(all).not.toContain(pid);
  });

  it('roots a process under an MCP server at the server\'s child, leaving the server alone', () => {
    const w = groupWorkloads(fleet(), opts).find((x) => x.pids.includes(111))!;
    expect(w.rootPid).toBe(111);
  });

  it('keeps a detached (setsid) job together at its own top process', () => {
    const w = groupWorkloads(fleet(), opts).find((x) => x.rootPid === 200)!;
    expect(w.pids).toHaveLength(9);
    expect(w.cpuTicksDelta).toBe(720);
  });

  it('honours the extra protect pattern', () => {
    const ws = groupWorkloads(fleet(), { ...opts, protectPattern: /run_pareto/ });
    // The shell and the driver match, so they are protected and llama-server roots at itself.
    expect(ws.find((w) => w.pids.includes(104))!.rootPid).toBe(104);
    expect(ws.flatMap((w) => w.pids)).not.toContain(102);
    expect(ws.flatMap((w) => w.pids)).not.toContain(103);
  });
});

describe('AGENT_HELPER_PATTERN', () => {
  it('matches MCP helpers however they were launched, and not ordinary jobs', () => {
    for (const cmd of [
      'sh -c "chrome-devtools-mcp" --wsEndpoint ws://127.0.0.1:9333',
      'node /home/u/.local/bin/chrome-devtools-wsl-bridge',
      'npm exec chrome-devtools-mcp@latest',
      'npx @modelcontextprotocol/server-github mcp',
      'python -m my_mcp_server',
    ]) expect(AGENT_HELPER_PATTERN.test(cmd), cmd).toBe(true);
    for (const cmd of [
      'python tools/run_pareto_3ctx.py --label c2s1',
      'llama-server -t 12 -c 204800',
      'python -m src.eval_v2 --device cpu',
      'node vitest.mjs run src/core/mcpx.test.ts',
    ]) expect(AGENT_HELPER_PATTERN.test(cmd), cmd).toBe(false);
  });
});

describe('selectOffender', () => {
  const workloads = groupWorkloads(fleet(), {
    activeTaskIds: new Set(['task-a', 'task-b']),
    protectedPids: new Set([100, 101]),
    isAgentService: isMcp,
  });

  it('for a GPU trip picks the GPU holder with the most memory: an idle model server over a busy GPU browser', () => {
    expect(selectOffender(workloads, ['gpu_channel_stall'])!.rootPid).toBe(102);
    expect(selectOffender(workloads, ['vram_near_spill'])!.rootPid).toBe(102);
  });

  it('never picks a CPU-only job for a GPU trip, however busy', () => {
    const offender = selectOffender(workloads, ['gpu_channel_stall'])!;
    expect(offender.usesGpu).toBe(true);
    expect(offender.rootPid).not.toBe(200);
  });

  it('for memory thrash picks the largest resident set', () => {
    expect(selectOffender(workloads, ['memory_thrash'])!.rootPid).toBe(200);
  });

  it('returns null rather than guess when no attributable GPU holder exists', () => {
    const cpuOnly = workloads.filter((w) => !w.usesGpu);
    expect(selectOffender(cpuOnly, ['vram_near_spill'])).toBeNull();
    expect(selectOffender([], ['memory_thrash'])).toBeNull();
  });
});

describe('formatFreezeFeedback', () => {
  const base = {
    incidentId: 'inc-1',
    trips: ['gpu_channel_stall'] as const,
    measurements: [{ signal: 'nvidia-smi unresponsive for', observed: 34, limit: 20, unit: 's' }],
    killed: { rootPid: 102, rootCommand: 'bash -c python tools/run_pareto_3ctx.py\n--label x', pidCount: 3, escalatedToSigkill: true },
    host: { load1: 29.74, cpuCount: 24, cpuSomePct: 57, memAvailableMib: 33_000, swapUsedMib: 9_700, vramUsedMib: 20_749, vramTotalMib: 24_576 },
    competitors: ['python (90% cpu)', 'tsc (345% cpu, not a Kookr task)'],
    incidentLogPath: '/home/u/.kookr/freeze-breaker-incidents.jsonl',
  };

  it('is one line carrying what was killed, why, the host state and what to change', () => {
    const text = formatFreezeFeedback(base);
    expect(text).not.toMatch(/[\n\r]/);
    expect(text).toContain('pid 102');
    expect(text).toContain('nvidia-smi unresponsive for 34s (limit 20s)');
    expect(text).toContain('load1 29.7 on 24 CPUs');
    expect(text).toContain('tsc (345% cpu, not a Kookr task)');
    expect(text).toContain('Before retrying:');
    expect(text).toContain('inc-1');
    expect(text).toContain('SIGTERM, then SIGKILL for those still running');
  });

  it('strips C1 control characters as well as newlines', () => {
    const text = formatFreezeFeedback({ ...base, killed: { ...base.killed, rootCommand: 'a\u009bb\u0085c' } });
    expect(text).not.toMatch(/[\u0080-\u009f]/);
  });

  it('stays within the length bound', () => {
    const text = formatFreezeFeedback({ ...base, killed: { ...base.killed, rootCommand: 'x'.repeat(5_000) } });
    expect(text.length).toBeLessThanOrEqual(MAX_FEEDBACK_CHARS);
  });
});
