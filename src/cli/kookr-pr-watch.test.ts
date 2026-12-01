import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, existsSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parsePlaybook } from '../core/playbook-parser.js';
import { COMPACT_THRESHOLD_BYTES, parseStateLines, serializeLine, tripState, type PrWatchLine } from '../core/pr-watch.js';
import { resolveScheduleProbe } from '../core/schedule-probe.js';
import { HELP_TEXT, main } from '../../bin/kookr.js';
import {
  EXIT_LAUNCH,
  PR_WATCH_HELP_TEXT,
  appendDurableSync,
  mailArgv,
  parsePrWatchArgs,
  runPrWatchCli,
  type CommandRunner,
  type PrWatchCliIo,
} from './kookr-pr-watch.js';

const REPO = 'acme/widgets';
const SHA1 = '1111111111111111111111111111111111111111';
const SHA2 = '2222222222222222222222222222222222222222';

interface FakePr {
  number: number;
  headRefOid: string;
  isDraft?: boolean;
  isCrossRepository?: boolean;
  author?: { login: string; __typename: string } | null;
  committedDate?: string;
  checks?: string | null;
}

/** A stand-in for `gh` (and a mail command), recording every call. */
class FakeHost {
  prs: FakePr[] = [];
  login = 'operator';
  failGraphql = false;
  hasNextPage = false;
  /** Runs once, while the tick waits on the GraphQL call. */
  duringQuery: (() => void) | null = null;
  calls: Array<{ cmd: string; args: string[]; input?: string }> = [];

  run: CommandRunner = async (cmd, args, opts) => {
    this.calls.push({ cmd, args, input: opts?.input });
    if (cmd !== 'gh') return { code: 0, stdout: '', stderr: '' };
    if (args[0] === 'api' && args[1] === 'user') return { code: 0, stdout: `${this.login}\n`, stderr: '' };
    if (args[0] === 'api' && args[1] === 'graphql') {
      if (this.failGraphql) return { code: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
      const query = args.find((a) => a.startsWith('query=')) ?? '';
      const node = (p: FakePr) => ({
        number: p.number,
        headRefOid: p.headRefOid,
        isDraft: p.isDraft ?? false,
        isCrossRepository: p.isCrossRepository ?? true,
        author: p.author === undefined ? { login: 'stranger', __typename: 'User' } : p.author,
        commits: { nodes: [{ commit: { committedDate: p.committedDate ?? '2026-12-01T10:00:00Z', statusCheckRollup: p.checks === null ? null : { state: p.checks ?? 'SUCCESS' } } }] },
      });
      if (query.includes('pullRequests(')) {
        const hook = this.duringQuery;
        this.duringQuery = null;
        hook?.();
        return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes: this.prs.map(node), pageInfo: { hasNextPage: this.hasNextPage } } } } }), stderr: '' };
      }
      const number = Number(args.find((a) => a.startsWith('number='))?.slice('number='.length));
      const p = this.prs.find((x) => x.number === number);
      const pullRequest = p ? { ...node(p), url: `https://github.com/${REPO}/pull/${p.number}`, state: 'OPEN' } : null;
      return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest } } }), stderr: '' };
    }
    return { code: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` };
  };

  ghCalls(): number {
    return this.calls.filter((c) => c.cmd === 'gh').length;
  }
}

let home: string;
let host: FakeHost;
let clock: Date;
let outLines: string[];
let errLines: string[];

function io(env: NodeJS.ProcessEnv = {}, over: Partial<PrWatchCliIo> = {}): PrWatchCliIo {
  return {
    env: { HOME: home, KOOKR_OPERATOR_SIGNAL_DIR: join(home, 'signals'), ...env },
    out: { log: (...a: unknown[]) => outLines.push(a.join(' ')) },
    err: { error: (...a: unknown[]) => errLines.push(a.join(' ')) },
    now: () => clock,
    run: host.run,
    fetchImpl: (async () => { throw new Error('no server in tests'); }) as unknown as typeof fetch,
    ...over,
  };
}

const stateLines = () => {
  const path = join(home, '.kookr', 'pr-watch', 'acme__widgets.jsonl');
  return existsSync(path) ? parseStateLines(readFileSync(path, 'utf8')) : [];
};
const signals = () => {
  const dir = join(home, 'signals');
  return existsSync(dir)
    ? readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('.')).map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')))
    : [];
};
const tick = (extra: string[] = [], env: NodeJS.ProcessEnv = {}, over: Partial<PrWatchCliIo> = {}) =>
  runPrWatchCli(['tick', '--repo', REPO, ...extra], io(env, over));

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pr-watch-'));
  host = new FakeHost();
  clock = new Date('2026-12-01T12:00:00Z');
  outLines = [];
  errLines = [];
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('kookr pr-watch tick', () => {
  it('launches once, then stays quiet on the same SHA after done', async () => {
    host.prs = [{ number: 7, headRefOid: SHA1 }];
    expect(await tick()).toBe(EXIT_LAUNCH);
    expect(outLines).toEqual(['launch #7 111111111111']);
    expect(stateLines()).toEqual([{ t: 'launch', pr: 7, sha: SHA1, ts: clock.toISOString() }]);

    expect(await runPrWatchCli(['done', '--repo', REPO, '--pr', '7', '--sha', SHA1, '--outcome', 'merged'], io())).toBe(0);
    outLines = [];
    expect(await tick()).toBe(0);
    expect(outLines).toEqual(['1 open PR, 0 due']);

    // A new push is reviewed again.
    host.prs = [{ number: 7, headRefOid: SHA2 }];
    expect(await tick()).toBe(EXIT_LAUNCH);
  });

  it('retries a SHA whose task died once, then never again', async () => {
    host.prs = [{ number: 7, headRefOid: SHA1 }];
    expect(await tick()).toBe(EXIT_LAUNCH);
    expect(await tick()).toBe(EXIT_LAUNCH);
    expect(await tick()).toBe(0);
    expect(stateLines().filter((l) => l.t === 'launch')).toHaveLength(2);
  });

  it('I1: never exits 42 when the launch line cannot be flushed', async () => {
    host.prs = [{ number: 7, headRefOid: SHA1 }];
    const code = await tick([], {}, { appendDurable: () => { throw new Error('EIO'); } });
    expect(code).toBe(1);
    expect(code).not.toBe(EXIT_LAUNCH);
  });

  it('I1: the launch line is on disk before 42 is returned', async () => {
    host.prs = [{ number: 7, headRefOid: SHA1 }];
    let flushed = false;
    const code = await tick([], {}, {
      appendDurable: (path, text) => {
        appendDurableSync(path, text);
        flushed = text.includes('"t":"launch"');
      },
    });
    expect(code).toBe(EXIT_LAUNCH);
    expect(flushed).toBe(true);
  });

  it('an empty --repo is an error (exit 1), a bad cap a usage error (exit 2)', async () => {
    expect(await runPrWatchCli(['tick', '--repo', '--daily-cap', '20'], io())).toBe(1);
    expect(await runPrWatchCli(['tick', '--repo', REPO, '--daily-cap', '0'], io())).toBe(2);
    expect(await runPrWatchCli(['tick', '--repo', REPO, '--pr-cap', 'abc'], io())).toBe(2);
    expect(host.ghCalls()).toBe(0);
  });

  it('trips at the daily cap: trip line, one alarm signal, the mail command, and no launch', async () => {
    host.prs = [1, 2, 3].map((n) => ({ number: n, headRefOid: `${n}`.repeat(40) }));
    const mail = ['--mail-command', 'mailer --to ~/addr'];
    expect(await tick(['--daily-cap', '2', ...mail])).toBe(EXIT_LAUNCH);
    expect(await tick(['--daily-cap', '2', ...mail])).toBe(EXIT_LAUNCH);
    outLines = [];
    expect(await tick(['--daily-cap', '2', ...mail])).toBe(0);
    expect(outLines).toHaveLength(1);
    expect(outLines[0]).toMatch(/^TRIPPED: dailyCap reached: 2 launches/);

    const lines = stateLines();
    expect(lines.map((l) => l.t)).toEqual(['launch', 'launch', 'trip', 'alarm']);
    const sent = signals();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ source: 'pr-watch', kind: 'alert' });
    expect(sent[0].detail).toContain(`kookr pr-watch reset --repo ${REPO}`);
    const mailCall = host.calls.find((c) => c.cmd === 'mailer');
    expect(mailCall?.args).toEqual(['--to', join(home, 'addr')]);
    expect(mailCall?.input).toMatch(/^Subject: \[kookr\] PR Watch stopped launching on acme\/widgets\n\n/);

    // Latched: no GitHub call, no launch, no new alarm until 24 h later.
    const ghBefore = host.ghCalls();
    clock = new Date(clock.getTime() + 60 * 60_000);
    expect(await tick(['--daily-cap', '2'])).toBe(0);
    expect(host.ghCalls()).toBe(ghBefore);
    expect(signals()).toHaveLength(1);

    clock = new Date(clock.getTime() + 24 * 60 * 60_000);
    expect(await tick(['--daily-cap', '2'])).toBe(0);
    expect(signals()).toHaveLength(2);
    expect(stateLines().filter((l) => l.t === 'alarm').map((l) => l.t === 'alarm' && l.kind)).toEqual(['trip', 'reminder']);
  });

  it('a reset re-arms, from a terminal or from inside a Kookr task', async () => {
    host.prs = [1, 2].map((n) => ({ number: n, headRefOid: `${n}`.repeat(40) }));
    await tick(['--daily-cap', '1']);
    expect(await tick(['--daily-cap', '1'])).toBe(0);
    expect(await tick(['--daily-cap', '1'])).toBe(0);

    expect(await runPrWatchCli(['reset', '--repo', REPO], io())).toBe(0);
    expect(await tick(['--daily-cap', '1'])).toBe(EXIT_LAUNCH);
    expect(await tick(['--daily-cap', '1'])).toBe(0); // tripped again: 1 launch since the reset
    expect(await runPrWatchCli(['reset', '--repo', REPO], io({ KOOKR_TASK_ID: 't-1' }))).toBe(0);
    expect(signals().some((s) => s.kind === 'clear' && s.source === 'pr-watch')).toBe(true);
    expect(await tick(['--daily-cap', '1'])).toBe(EXIT_LAUNCH);
  });

  it('6 failed ticks in a row raise one alarm; a good tick writes tick-recovered once', async () => {
    host.failGraphql = true;
    for (let i = 0; i < 5; i++) expect(await tick()).toBe(1);
    expect(signals()).toHaveLength(0);
    expect(await tick()).toBe(1);
    expect(signals()).toHaveLength(1);
    expect(signals()[0].title).toContain('cannot read');
    for (let i = 0; i < 6; i++) await tick();
    expect(signals()).toHaveLength(1);

    host.failGraphql = false;
    await tick();
    await tick();
    expect(stateLines().filter((l) => l.t === 'tick-recovered')).toHaveLength(1);
  });

  it('runs from the real playbook probe argv, including an empty mail command', async () => {
    const raw = readFileSync(join(__dirname, '..', '..', 'plugin', 'playbooks', 'pr-watch.md'), 'utf8');
    const playbook = parsePlaybook(raw, 'pr-watch.md', process.cwd(), 'plugin');
    const defaults = Object.fromEntries(playbook.parameters.filter((p) => p.default !== undefined).map((p) => [p.name, p.default as string]));
    const spec = resolveScheduleProbe({ playbookPath: 'pr-watch.md', probe: playbook.probe, parameters: { ...defaults, repo: REPO } });
    expect(spec?.escalateOnExit).toEqual([42]);
    expect(spec?.argv.slice(0, 3)).toEqual(['kookr', 'pr-watch', 'tick']);
    const parsed = parsePrWatchArgs(spec!.argv.slice(2));
    expect(parsed).toMatchObject({ verb: 'tick', repo: REPO, dailyCap: '20', prCap: '4', trustedBots: 'dependabot[bot],renovate[bot]', mailCommand: '' });
    expect(parsed.error).toBeUndefined();

    host.prs = [{ number: 3, headRefOid: SHA1 }];
    expect(await runPrWatchCli(spec!.argv.slice(2), io())).toBe(EXIT_LAUNCH);

    // An unresolved repo parameter never launches.
    const blank = resolveScheduleProbe({ playbookPath: 'pr-watch.md', probe: playbook.probe, parameters: { ...defaults, repo: '' } });
    expect(await runPrWatchCli(blank!.argv.slice(2), io())).toBe(1);
  });
});

describe('kookr pr-watch tick: the state file', () => {
  const statePath = () => join(home, '.kookr', 'pr-watch', 'acme__widgets.jsonl');
  const old = (days: number) => new Date(clock.getTime() - days * 86_400_000).toISOString();

  it('compacts a file over 1 MB atomically, keeping the trip, open-PR lines and a done appended mid-tick', async () => {
    mkdirSync(join(home, '.kookr', 'pr-watch'), { recursive: true });
    const filler: PrWatchLine[] = [];
    for (let i = 0; filler.length * 110 < COMPACT_THRESHOLD_BYTES + 50_000; i++) {
      filler.push({ t: 'launch', pr: 1000 + i, sha: `${'e'.repeat(39)}${i % 10}`, ts: old(60) });
    }
    const seeded: PrWatchLine[] = [
      { t: 'trip', reason: 'old trip', ts: old(90) },
      { t: 'reset', ts: old(89) },
      ...filler,
      { t: 'launch', pr: 7, sha: SHA1, ts: old(45) },
    ];
    writeFileSync(statePath(), seeded.map(serializeLine).join(''));
    expect(statSync(statePath()).size).toBeGreaterThan(COMPACT_THRESHOLD_BYTES);

    host.prs = [{ number: 7, headRefOid: SHA1 }, { number: 8, headRefOid: SHA2, isDraft: true }];
    host.duringQuery = () => appendDurableSync(statePath(), serializeLine({ t: 'done', pr: 7, sha: SHA1, outcome: 'merged', ts: old(0) }));
    expect(await tick()).toBe(0);

    expect(statSync(statePath()).size).toBeLessThan(10_000);
    const kept = stateLines();
    expect(kept.some((l) => l.t === 'launch' && l.pr >= 1000)).toBe(false);
    expect(kept).toContainEqual({ t: 'launch', pr: 7, sha: SHA1, ts: old(45) });
    expect(kept.some((l) => l.t === 'done' && l.pr === 7)).toBe(true);
    expect(kept.some((l) => l.t === 'reset')).toBe(true);
    expect(tripState(kept).tripped).toBe(false);
    expect(readdirSync(join(home, '.kookr', 'pr-watch')).filter((f) => f.includes('.compact-'))).toEqual([]);
  });

  it('does not compact when GitHub has more than 100 open PRs', async () => {
    mkdirSync(join(home, '.kookr', 'pr-watch'), { recursive: true });
    const filler = Array.from({ length: 12_000 }, (_, i): PrWatchLine => ({ t: 'launch', pr: 1000 + i, sha: 'e'.repeat(40), ts: old(60) }));
    writeFileSync(statePath(), filler.map(serializeLine).join(''));
    const before = statSync(statePath()).size;
    host.hasNextPage = true;
    await tick();
    expect(statSync(statePath()).size).toBeGreaterThanOrEqual(before);
    expect(errLines.join('\n')).toContain('more than 100 open PRs');
  });

  it('a torn last line does not swallow the next append', async () => {
    mkdirSync(join(home, '.kookr', 'pr-watch'), { recursive: true });
    writeFileSync(statePath(), '{"t":"launch","pr":3,"sh');
    host.prs = [{ number: 7, headRefOid: SHA1 }];
    expect(await tick()).toBe(EXIT_LAUNCH);
    expect(stateLines()).toEqual([{ t: 'launch', pr: 7, sha: SHA1, ts: clock.toISOString() }]);
  });

  it('a local read failure is recorded as a tick error, never a launch', async () => {
    mkdirSync(join(home, '.kookr', 'pr-watch'), { recursive: true });
    writeFileSync(statePath(), '');
    chmodSync(statePath(), 0o200); // write-only: reading fails, appending works
    host.prs = [{ number: 7, headRefOid: SHA1 }];
    try {
      const code = await tick();
      if (process.getuid?.() === 0) return; // root reads anyway
      expect(code).toBe(1);
      chmodSync(statePath(), 0o600);
      expect(stateLines().map((l) => l.t)).toEqual(['tick-error']);
    } finally {
      chmodSync(statePath(), 0o600);
    }
  });
});

describe('kookr pr-watch next / done / status', () => {
  it('next names the owned launch and its trust; exits 1 when none', async () => {
    expect(await runPrWatchCli(['next', '--repo', REPO, '--json'], io())).toBe(1);
    host.prs = [{ number: 9, headRefOid: SHA1, isCrossRepository: false, author: { login: 'dependabot', __typename: 'Bot' } }];
    await tick();
    outLines = [];
    expect(await runPrWatchCli(['next', '--repo', REPO, '--json'], io())).toBe(0);
    const report = JSON.parse(outLines[0]);
    expect(report).toMatchObject({ pr: 9, sha: SHA1, attempt: 1, trusted: true, author: 'dependabot[bot]', state: 'OPEN', currentSha: SHA1 });
  });

  it('a fork PR is untrusted even from the operator', async () => {
    host.prs = [{ number: 9, headRefOid: SHA1, isCrossRepository: true, author: { login: 'operator', __typename: 'User' }, committedDate: '2026-12-01T08:00:00Z' }];
    await tick();
    outLines = [];
    await runPrWatchCli(['next', '--repo', REPO, '--json'], io());
    expect(JSON.parse(outLines[0]).trusted).toBe(false);
  });

  it('done validates its arguments', async () => {
    expect(await runPrWatchCli(['done', '--repo', REPO, '--pr', 'x', '--sha', SHA1, '--outcome', 'merged'], io())).toBe(2);
    expect(await runPrWatchCli(['done', '--repo', REPO, '--pr', '1', '--sha', 'zz', '--outcome', 'merged'], io())).toBe(2);
    expect(await runPrWatchCli(['done', '--repo', REPO, '--pr', '1', '--sha', SHA1, '--outcome', 'great'], io())).toBe(2);
  });

  it('status --json reports the state', async () => {
    host.prs = [{ number: 7, headRefOid: SHA1 }];
    await tick();
    outLines = [];
    expect(await runPrWatchCli(['status', '--repo', REPO, '--json'], io())).toBe(0);
    expect(JSON.parse(outLines[0])).toMatchObject({ tripped: false, unfinished: [{ pr: 7, sha: SHA1 }] });
  });
});

describe('kookr pr-watch enable / disable', () => {
  function fakeServer(schedules: unknown[] = []) {
    const requests: Array<{ method: string; path: string; body?: unknown }> = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      const method = init?.method ?? 'GET';
      requests.push({ method, path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
      const body = method === 'GET' ? { schedules } : method === 'POST' ? { id: 'new-id' } : {};
      return new Response(JSON.stringify(body), { status: method === 'POST' ? 201 : 200 });
    }) as unknown as typeof fetch;
    return { requests, fetchImpl };
  }
  const env = { KOOKR_API_BASE_URL: 'http://127.0.0.1:9' };

  it('creates the schedule on the plugin playbook, after writing the baseline', async () => {
    host.prs = [{ number: 1, headRefOid: SHA1 }, { number: 2, headRefOid: SHA2 }];
    const server = fakeServer();
    const code = await runPrWatchCli(['enable', '--repo', REPO, '--cwd', home, '--baseline'], io(env, { fetchImpl: server.fetchImpl }));
    expect(code).toBe(0);
    expect(stateLines().filter((l) => l.t === 'done').map((l) => l.t === 'done' && l.outcome)).toEqual(['skipped', 'skipped']);
    const post = server.requests.find((r) => r.method === 'POST');
    expect(post?.body).toMatchObject({
      cron: '*/10 * * * *',
      cwd: home,
      enabled: true,
      playbook: { path: 'pr-watch.md', scope: 'plugin', parameters: { repo: REPO, dailyCap: '20', prCap: '4', mailCommand: '' } },
    });
    expect(await tick()).toBe(0);
  });

  it('updates an existing schedule and suggests --baseline for a large backlog', async () => {
    host.prs = [1, 2, 3].map((n) => ({ number: n, headRefOid: `${n}`.repeat(40) }));
    const server = fakeServer([{ id: 's1', playbook: { path: 'pr-watch.md', parameters: { repo: REPO } } }]);
    const code = await runPrWatchCli(['enable', '--repo', REPO, '--cwd', home, '--daily-cap', '3'], io(env, { fetchImpl: server.fetchImpl }));
    expect(code).toBe(0);
    expect(outLines.join('\n')).toContain('3 due for a review now');
    expect(outLines.join('\n')).toContain('--baseline');
    expect(server.requests.filter((r) => r.method === 'PATCH').map((r) => r.body)).toEqual([
      expect.objectContaining({ cron: '*/10 * * * *' }),
      { enabled: true },
    ]);
  });

  it('status --json reports whether the schedule is enabled, and null when it cannot tell', async () => {
    const statusOf = async (over: Partial<PrWatchCliIo>, extraEnv: NodeJS.ProcessEnv = {}) => {
      outLines = [];
      expect(await runPrWatchCli(['status', '--repo', REPO, '--json'], io({ ...env, ...extraEnv }, over))).toBe(0);
      return JSON.parse(outLines[0]).scheduleEnabled;
    };
    const watched = (enabled: boolean, repo = REPO) => ({ id: 's1', enabled, playbook: { path: 'pr-watch.md', parameters: { repo } } });
    // Read inside a task too: goal-supervisor calls it from its own task.
    expect(await statusOf({ fetchImpl: fakeServer([watched(true)]).fetchImpl }, { KOOKR_TASK_ID: 't' })).toBe(true);
    expect(await statusOf({ fetchImpl: fakeServer([watched(false)]).fetchImpl })).toBe(false);
    expect(await statusOf({ fetchImpl: fakeServer([watched(true, 'acme/other')]).fetchImpl })).toBe(false);
    expect(await statusOf({ fetchImpl: fakeServer([]).fetchImpl })).toBe(false);
    // The default io() fetch throws: no server answered.
    expect(await statusOf({})).toBeNull();
    const failing = (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch;
    expect(await statusOf({ fetchImpl: failing })).toBeNull();
  });

  it('status prints the schedule state as text', async () => {
    await runPrWatchCli(['status', '--repo', REPO], io(env, { fetchImpl: fakeServer([{ id: 's1', enabled: true, playbook: { path: 'pr-watch.md', parameters: { repo: REPO } } }]).fetchImpl }));
    expect(outLines).toContain('Schedule: enabled');
    outLines = [];
    await runPrWatchCli(['status', '--repo', REPO], io());
    expect(outLines).toContain('Schedule: unknown (the schedule lookup failed)');
  });

  it('enable refuses a --cwd that is not a directory', async () => {
    const server = fakeServer();
    expect(await runPrWatchCli(['enable', '--repo', REPO, '--cwd', join(home, 'missing')], io(env, { fetchImpl: server.fetchImpl }))).toBe(2);
    expect(server.requests).toHaveLength(0);
  });

  it('enable and disable also work inside a Kookr task', async () => {
    host.prs = [];
    const server = fakeServer([{ id: 's1', playbook: { path: 'pr-watch.md', parameters: { repo: REPO } } }]);
    expect(await runPrWatchCli(['enable', '--repo', REPO, '--cwd', home], io({ ...env, KOOKR_TASK_ID: 't' }, { fetchImpl: server.fetchImpl }))).toBe(0);
    expect(server.requests.filter((r) => r.method === 'PATCH').at(-1)).toEqual({ method: 'PATCH', path: '/api/schedules/s1', body: { enabled: true } });
    expect(await runPrWatchCli(['disable', '--repo', REPO], io({ ...env, KOOKR_TASK_ID: 't' }, { fetchImpl: server.fetchImpl }))).toBe(0);
    expect(server.requests.at(-1)).toEqual({ method: 'PATCH', path: '/api/schedules/s1', body: { enabled: false } });
  });
});

describe('exit 42 has exactly one source', () => {
  it('only the launch branch of tick returns EXIT_LAUNCH, right after the launch append', () => {
    const src = readFileSync(join(__dirname, 'kookr-pr-watch.ts'), 'utf8');
    expect(src.match(/return EXIT_LAUNCH\b/g)).toHaveLength(1);
    expect(src).not.toMatch(/return\s+42\b|process\.exit|exitCode\s*=/);
    const use = src.indexOf('return EXIT_LAUNCH;');
    const launchAppend = src.lastIndexOf("append(repo, io, { t: 'launch'", use);
    expect(launchAppend).toBeGreaterThan(0);
    expect(src.slice(launchAppend, use)).not.toMatch(/\breturn\b(?! EXIT_ERROR)/);
  });
});

describe('mailArgv', () => {
  it('splits like a probe command and expands a leading ~/', () => {
    expect(mailArgv('curl --netrc-file ~/.kookr/m.netrc --mail-rcpt "a b" --upload-file -', { HOME: '/h' }))
      .toEqual(['curl', '--netrc-file', '/h/.kookr/m.netrc', '--mail-rcpt', 'a b', '--upload-file', '-']);
  });
});

describe('kookr pr-watch through the main binary', () => {
  async function viaMain(argv: string[]): Promise<{ codes: number[]; logs: string[] }> {
    const logs: string[] = [];
    const codes: number[] = [];
    try {
      await main({
        argv,
        env: { HOME: home },
        out: { log: (m: string) => logs.push(m), error: () => undefined },
        err: { error: () => undefined },
        exit: ((c: number) => { codes.push(c); }) as (code: number) => never,
      });
    } finally {
      process.exitCode = undefined;
    }
    return { codes, logs };
  }

  it('dispatches help and lists pr-watch in root help', async () => {
    expect(await viaMain(['pr-watch', '--help'])).toEqual({ codes: [0], logs: [PR_WATCH_HELP_TEXT] });
    expect(HELP_TEXT).toContain('kookr pr-watch tick|next|done|status|reset|enable|disable');
  });

  it('passes the verb exit code through unchanged (an empty --repo is 1, never a launch)', async () => {
    expect((await viaMain(['pr-watch', 'tick', '--repo'])).codes).toEqual([1]);
    expect((await viaMain(['pr-watch', 'done', '--repo', REPO, '--pr', '1', '--sha', SHA1, '--outcome', 'nope'])).codes).toEqual([2]);
  });
});
