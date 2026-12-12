import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { T0, at, sentinelState } from '../../core/__fixtures__/sentinel-builders.js';
import type { ProcessInfo } from '../../core/long-running-jobs.js';
import { UNKNOWN, type SentinelState } from '../../core/sentinel/types.js';
import type { Task } from '../../core/tasks.js';
import type { UserInputDeliverySnapshot, UserInputDeliverySource } from '../../shared/contracts/user-input-delivery.js';
import { createSentinelFactsPort, type SentinelFactsDeps } from './sentinel-facts.js';

let dir: string;
let state: SentinelState;
let tasks: Task[];
let deliveries: Record<string, UserInputDeliverySnapshot[]>;
let table: ProcessInfo[];
let rootPid: number | null;
let paneAt: number | undefined;
let serverStartedAtMs: number;

const iso = (ms: number): string => new Date(ms).toISOString();

function task(over: Partial<Task> & { id: string }): Task {
  return {
    name: over.id,
    prompt: '',
    cwd: '/x',
    agentType: 'claude-code',
    status: 'inProgress',
    sessions: [{ tmuxSession: `${over.id}-s1`, agentType: 'claude-code', cwd: '/x', createdAt: new Date(T0), transcriptPath: undefined }],
    createdAt: new Date(T0),
    updatedAt: new Date(T0),
    ...over,
  } as Task;
}

function delivery(source: UserInputDeliverySource, atMs: number): UserInputDeliverySnapshot {
  return { deliveryId: `d${atMs}`, sessionId: 'lead-1-s1', deliverySeq: 1, source, text: 'hi', status: 'submitted_by_agent', createdAt: iso(atMs), updatedAt: iso(atMs) };
}

function port(over: Partial<SentinelFactsDeps> = {}) {
  return createSentinelFactsPort({
    taskStore: { getTask: (id) => tasks.find((t) => t.id === id), viewTasks: () => tasks },
    watchdog: { getState: () => (paneAt === undefined ? undefined : { lastPaneChangeAt: paneAt }) },
    getSessionRootPid: async () => rootPid,
    readProcessTable: () => table,
    getDeliveries: (sessionId) => deliveries[sessionId] ?? [],
    dispositionLedgerPath: join(dir, 'disposition.jsonl'),
    serverStartedAtMs,
    readTranscript: async () => ({ contextTokens: 5, lastTurnEndAtMs: UNKNOWN, lastAssistantAtMs: UNKNOWN, compactBoundariesAtMs: [], markers: [] }),
    ...over,
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sentinel-facts-'));
  state = sentinelState({ handoffDir: join(dir, 'handoff') });
  mkdirSync(state.handoffDir, { recursive: true });
  tasks = [task({ id: 'lead-1', name: 'LFM3 lead' })];
  deliveries = {};
  table = [];
  rootPid = null;
  paneAt = undefined;
  serverStartedAtMs = T0 - 24 * 3_600_000;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const gather = async (over: Partial<SentinelFactsDeps> = {}, nowMs = at(60)) => (await port(over)(state, nowMs))!;

describe('lead facts', () => {
  it('is undefined when the lead task is gone', async () => {
    tasks = [];
    expect(await port()(state, at(1))).toBeUndefined();
  });

  it('reads a live lead: name, screen change from the watchdog, completion_ready, unknowns as unknown', async () => {
    paneAt = at(50);
    tasks = [task({ id: 'lead-1', name: 'LFM3 lead', finishedSignalAt: iso(at(40)) })];
    const { lead } = await gather();
    expect(lead).toMatchObject({ taskId: 'lead-1', name: 'LFM3 lead', live: true, lastScreenChangeAtMs: at(50), completionReadyAtMs: at(40) });
    expect(lead.terminal).toBeUndefined();
    expect(lead.descendants).toBe(UNKNOWN); // no session root
    paneAt = undefined;
    expect((await gather()).lead.lastScreenChangeAtMs).toBe(UNKNOWN);
  });

  it('a lead that is not running is not live and has no terminal fact', async () => {
    tasks = [task({ id: 'lead-1', status: 'pending' })];
    const { lead } = await gather();
    expect(lead.live).toBe(false);
    expect(lead.terminal).toBeUndefined();
  });

  it('a reclaimed terminal lead carries the receipt and the disposition source and kind', async () => {
    tasks = [task({ id: 'lead-1', status: 'terminated', terminalReceipt: { reason: 'timeout', source: 'watchdog', at: iso(at(30)) } as Task['terminalReceipt'] })];
    const entry = (taskId: string, atMs: number, source: string, disposition: string) =>
      JSON.stringify({ schemaVersion: 'disposition-ledger.v1', taskId, disposition, detail: 'd', incidentId: 'i', source, at: iso(atMs) });
    writeFileSync(join(dir, 'disposition.jsonl'), [
      entry('lead-1', at(-600), 'crash-recovery', 'respawned'), // an older episode
      entry('other', at(30), 'hung-task-reaper', 'obsolete'),
      entry('lead-1', at(30), 'hung-suspect-ttl', 'needs-human'),
    ].join('\n') + '\n');
    const { lead } = await gather();
    expect(lead.live).toBe(false);
    expect(lead.terminal).toMatchObject({
      status: 'terminated', transitionSource: 'watchdog', reason: 'timeout', terminalAtMs: at(30),
      disposition: { kind: 'needs-human', source: 'hung-suspect-ttl' },
    });
  });

  it('no ledger entry for the episode is null; an unreadable ledger is unknown', async () => {
    tasks = [task({ id: 'lead-1', status: 'terminated', terminalReceipt: { reason: 'manual', source: 'user', at: iso(at(30)) } as Task['terminalReceipt'] })];
    expect((await gather()).lead.terminal?.disposition).toBeNull(); // missing file
    mkdirSync(join(dir, 'ledger-dir'));
    expect((await gather({ dispositionLedgerPath: join(dir, 'ledger-dir') })).lead.terminal?.disposition).toBe(UNKNOWN);
  });

  it('a terminal task from before receipts reads as unknown_legacy, not a guess', async () => {
    tasks = [task({ id: 'lead-1', status: 'cancelled', finishedAt: new Date(at(20)) })];
    expect((await gather()).lead.terminal).toMatchObject({ transitionSource: 'unknown_legacy', reason: 'unknown_legacy', terminalAtMs: at(20) });
  });
});

describe('descendant processes', () => {
  const proc = (pid: number, ppid: number, comm: string, command: string, startedAtMs: number | null): ProcessInfo => ({ pid, ppid, comm, command, startedAtMs });

  it('lists the lead\'s own long job with a sanitised command and its start time', async () => {
    rootPid = 100;
    table = [
      proc(100, 1, 'dtach', 'dtach -A', at(-100)),
      proc(101, 100, 'claude', 'claude', at(-100)),
      proc(102, 101, 'bash', 'bash', at(-90)),
      proc(103, 102, 'python3', 'python3 train.py\n--token secret', at(0)),
    ];
    const { lead } = await gather();
    expect(lead.descendants).toEqual([{ pid: 103, command: 'python3 train.py --token secret', startedAtMs: at(0) }]);
  });

  it('is an empty list (known) when the session has no job, unknown when the process table cannot be read', async () => {
    rootPid = 100;
    table = [proc(100, 1, 'dtach', 'dtach', at(-100)), proc(101, 100, 'claude', 'claude', at(-100))];
    expect((await gather()).lead.descendants).toEqual([]);
    table = [];
    expect((await gather()).lead.descendants).toBe(UNKNOWN);
    table = [proc(1, 0, 'init', 'init', null)]; // the root is not in the table
    expect((await gather()).lead.descendants).toBe(UNKNOWN);
  });

  it('is unknown when reading the session root throws', async () => {
    const { lead } = await gather({ getSessionRootPid: async () => { throw new Error('backend down'); } });
    expect(lead.descendants).toBe(UNKNOWN);
  });
});

describe('operator activity', () => {
  it('counts dashboard, Telegram, Lucy and operator-via-sentinel input, and never the sentinel\'s own lines', async () => {
    deliveries['lead-1-s1'] = [
      delivery('respond', at(10)),
      delivery('sentinel', at(50)),
      delivery('github_watcher', at(55)),
      delivery('operator-via-sentinel', at(20)),
    ];
    expect((await gather()).operator.lastOperatorInputAtMs).toBe(at(20));
    deliveries['lead-1-s1'] = [delivery('directReply', at(30)), delivery('lucy_operator', at(40))];
    expect((await gather()).operator.lastOperatorInputAtMs).toBe(at(40));
  });

  it('no input is null once the server has been up longer than the recent window, unknown right after a boot', async () => {
    expect((await gather()).operator.lastOperatorInputAtMs).toBeNull();
    serverStartedAtMs = at(60) - 5 * 60_000;
    expect((await gather()).operator.lastOperatorInputAtMs).toBe(UNKNOWN);
  });
});

describe('children', () => {
  it('lists the lead\'s workers only, with end time, source and whether a result was delivered', async () => {
    tasks = [
      task({ id: 'lead-1' }),
      task({ id: 'w-running', parentTaskId: 'lead-1' }),
      task({ id: 'w-done', parentTaskId: 'lead-1', status: 'completed', terminalReceipt: { reason: 'completed', source: 'task_self', at: iso(at(20)) } as Task['terminalReceipt'] }),
      task({ id: 'w-reaped', parentTaskId: 'lead-1', status: 'terminated', terminalReceipt: { reason: 'timeout', source: 'watchdog', at: iso(at(30)) } as Task['terminalReceipt'] }),
      task({ id: 'stranger', parentTaskId: 'someone-else', status: 'completed' }),
    ];
    writeFileSync(join(dir, 'disposition.jsonl'), `${JSON.stringify({ schemaVersion: 'disposition-ledger.v1', taskId: 'w-reaped', disposition: 'needs-human', detail: 'd', incidentId: 'i', source: 'hung-suspect-ttl', at: iso(at(30)) })}\n`);
    const { children } = await gather();
    expect(children).toEqual([
      { taskId: 'w-running', name: 'w-running', startedAtMs: T0 },
      { taskId: 'w-done', name: 'w-done', startedAtMs: T0, ended: { atMs: at(20), status: 'completed', source: 'task_self', delivered: true } },
      { taskId: 'w-reaped', name: 'w-reaped', startedAtMs: T0, ended: { atMs: at(30), status: 'terminated', source: 'hung-suspect-ttl', delivered: false } },
    ]);
  });
});

describe('handoff facts', () => {
  it('reads file mtimes, null for a missing file, and declared jobs from fleet-state.json', async () => {
    expect((await gather()).handoff).toEqual({ handoffMtimeMs: null, fleetStateMtimeMs: null, declaredJobs: [] });
    writeFileSync(join(state.handoffDir, 'handoff.md'), 'x');
    writeFileSync(join(state.handoffDir, 'fleet-state.json'), JSON.stringify({ jobs: [{ pid: process.pid, expectedEnd: iso(at(200)) }, { pid: 2_000_000_000 }] }));
    const { handoff } = await gather();
    expect(handoff.handoffMtimeMs).toBeGreaterThan(0);
    expect(handoff.fleetStateMtimeMs).toBeGreaterThan(0);
    expect(handoff.declaredJobs).toEqual([
      { pid: process.pid, alive: true, expectedEndAtMs: at(200) },
      { pid: 2_000_000_000, alive: false },
    ]);
  });

  it('a malformed fleet-state.json is unknown, so it never explains a stall', async () => {
    for (const body of ['{oops', JSON.stringify({ jobs: 'x' }), JSON.stringify({ jobs: [{ pid: 'a' }] })]) {
      writeFileSync(join(state.handoffDir, 'fleet-state.json'), body);
      expect((await gather()).handoff.declaredJobs).toBe(UNKNOWN);
    }
  });
});

describe('transcript facts', () => {
  it('reads the latest session\'s transcript path, and is unknown without one', async () => {
    const seen: Array<string | undefined> = [];
    tasks = [task({ id: 'lead-1', sessions: [{ tmuxSession: 'a', transcriptPath: '/old.jsonl' }, { tmuxSession: 'b', transcriptPath: '/new.jsonl' }] as Task['sessions'] })];
    await gather({ readTranscript: async (p) => { seen.push(p); return { contextTokens: UNKNOWN, lastTurnEndAtMs: UNKNOWN, lastAssistantAtMs: UNKNOWN, compactBoundariesAtMs: UNKNOWN, markers: UNKNOWN }; } });
    expect(seen).toEqual(['/new.jsonl']);
    tasks = [task({ id: 'lead-1' })];
    const facts = await port({ readTranscript: undefined })(state, at(60));
    expect(facts!.transcript.contextTokens).toBe(UNKNOWN);
  });
});
