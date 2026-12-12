import { describe, expect, it } from 'vitest';
import { DRY_RUN_NOTICE, formatSentinel, parseDuration, parseSentinelArgs, runSentinelCli } from './kookr-sentinel.js';

const NOW = new Date('2026-11-21T10:00:00.000Z');

function row(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sentinelId: id, leadTaskId: 'lead-1', leadName: 'LFM3 lead', status: 'active', expiresAt: '2026-11-22T10:00:00.000Z',
    tick: { lastAt: '2026-11-21T09:58:00.000Z', ageMs: 120_000 },
    duties: [{ duty: 'backstop', decision: 'alive', reason: 'last sign of life 09:55, 5 min ago', at: '2026-11-21T09:58:00.000Z' }],
    contextTokens: 312_000, compaction: { step: 'idle', failures: 0 }, dedup: [], wouldHaveDone: 2,
    ...over,
  };
}

interface Call { method: string; url: string; body?: unknown }

function run(argv: string[], handler: (c: Call) => { status: number; body: unknown }) {
  const logs: string[] = [];
  const errs: string[] = [];
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? 'GET', url: String(url), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) };
    calls.push(call);
    const r = handler(call);
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
  return {
    logs, errs, calls,
    promise: runSentinelCli(argv, {
      env: { KOOKR_API_BASE_URL: 'http://127.0.0.1:4999' },
      out: { log: (...a: unknown[]) => logs.push(a.join(' ')) },
      err: { error: (...a: unknown[]) => errs.push(a.join(' ')) },
      fetchImpl, now: () => NOW,
    }),
  };
}

describe('parseDuration / parseSentinelArgs', () => {
  it('parses m, h and d, and rejects anything else', () => {
    expect(parseDuration('90m')).toBe(90 * 60_000);
    expect(parseDuration('3h')).toBe(3 * 3_600_000);
    expect(parseDuration('2d')).toBe(2 * 86_400_000);
    for (const bad of ['3', 'h', '3w', '-1h', '']) expect(parseDuration(bad), bad).toBeUndefined();
  });

  it('parses start flags in both spellings and flags errors', () => {
    expect(parseSentinelArgs(['start', '--target', 't1', '--for=2d', '--dry-run', '--no-telegram', '--json']))
      .toEqual({ subcommand: 'start', target: 't1', forMs: 2 * 86_400_000, dryRun: true, noTelegram: true, json: true, help: false });
    expect(parseSentinelArgs(['start', '--for', '3w']).error).toMatch(/--for must look like/);
    expect(parseSentinelArgs(['start', '--target']).error).toMatch(/needs a value/);
    expect(parseSentinelArgs(['status', '--bogus']).error).toMatch(/unknown option/);
    expect(parseSentinelArgs(['status', 'a', 'b']).error).toMatch(/unexpected extra/);
  });
});

describe('kookr sentinel start', () => {
  it('posts the target and duration, and says every duty is a dry run', async () => {
    const r = run(['start', '--target', 'lead-1', '--for', '3h', '--no-telegram'], () => ({ status: 201, body: { ok: true, sentinel: row('abc123') } }));
    expect(await r.promise).toBe(0);
    expect(r.calls[0]).toMatchObject({ method: 'POST', url: 'http://127.0.0.1:4999/api/sentinels', body: { target: 'lead-1', forMs: 3 * 3_600_000, noTelegram: true } });
    expect(r.logs.join('\n')).toContain(DRY_RUN_NOTICE);
  });

  it('--dry-run sends nothing extra: the server is always a dry run', async () => {
    const r = run(['start', '--target', 'lead-1', '--dry-run'], () => ({ status: 201, body: { ok: true, sentinel: row('abc123') } }));
    expect(await r.promise).toBe(0);
    expect(r.calls[0].body).toEqual({ target: 'lead-1' });
  });

  it('exits 2 with the server\'s reason when preflight refuses; --json carries the code', async () => {
    const refuse = () => ({ status: 409, body: { error: 'Task lead-1 is already covered by sentinel abc123.', code: 'already_covered' } });
    const plain = run(['start', '--target', 'lead-1'], refuse);
    expect(await plain.promise).toBe(2);
    expect(plain.errs.join('')).toContain('already covered');
    const json = run(['start', '--target', 'lead-1', '--json'], refuse);
    expect(await json.promise).toBe(2);
    expect(JSON.parse(json.logs[0])).toMatchObject({ ok: false, code: 'ALREADY_COVERED' });
  });

  it('a start refused by KOOKR_SENTINEL_DISABLED (503, code disabled) exits 2 with the reason; a bare 503 is a server error (4)', async () => {
    const off = () => ({ status: 503, body: { error: 'Sentinels are switched off (KOOKR_SENTINEL_DISABLED).', code: 'disabled' } });
    const plain = run(['start', '--target', 'lead-1'], off);
    expect(await plain.promise).toBe(2);
    expect(plain.errs.join('')).toContain('KOOKR_SENTINEL_DISABLED');
    const json = run(['start', '--target', 'lead-1', '--json'], off);
    expect(await json.promise).toBe(2);
    expect(JSON.parse(json.logs[0])).toMatchObject({ ok: false, code: 'DISABLED' });
    expect(await run(['start', '--target', 'lead-1'], () => ({ status: 503, body: { error: 'down' } })).promise).toBe(4);
  });

  it('needs --target, and reports a server error as exit 4', async () => {
    expect(await run(['start'], () => ({ status: 200, body: {} })).promise).toBe(2);
    expect(await run(['start', '--target', 'x'], () => ({ status: 500, body: {} })).promise).toBe(4);
  });
});

describe('kookr sentinel status / stop', () => {
  const list = (rows: unknown[], disabled = false) => () => ({ status: 200, body: { sentinels: rows, disabled } });

  it('shows tick age, last error, each duty decision with its reason, context and compaction step, expiry', async () => {
    const r = run(['status'], list([row('abc123', { tick: { lastAt: '2026-11-21T09:58:00.000Z', ageMs: 120_000, lastError: { at: 'x', message: 'boom' } } })]));
    expect(await r.promise).toBe(0);
    const text = r.logs.join('\n');
    expect(text).toContain(DRY_RUN_NOTICE);
    expect(text).toContain('abc123  active  dry run');
    expect(text).toContain('tick:       2m ago  LAST ERROR: boom');
    expect(text).toContain('backstop        alive: last sign of life 09:55, 5 min ago');
    expect(text).toContain('312k tokens  compaction: idle');
    expect(text).toContain('expires:    2026-11-22T10:00:00.000Z (in 24h)');
  });

  it('prints unknown context as unknown, and a disabled banner and empty hint', async () => {
    expect(formatSentinel(row('a', { contextTokens: 'unknown' }) as never, NOW).join('\n')).toContain('context:    unknown');
    const r = run(['status'], list([], true));
    expect(await r.promise).toBe(0);
    expect(r.logs.join('\n')).toContain('DISABLED by KOOKR_SENTINEL_DISABLED');
    expect(r.logs.join('\n')).toContain('No sentinels');
  });

  it('selects by exact id or unique prefix; unknown is 2, ambiguous is 5; --json envelope', async () => {
    const rows = [row('abc111'), row('abc222'), row('zzz999')];
    expect(await run(['status', 'zzz'], list(rows)).promise).toBe(0);
    expect(await run(['status', 'nope'], list(rows)).promise).toBe(2);
    expect(await run(['status', 'abc'], list(rows)).promise).toBe(5);
    const j = run(['status', 'abc111', '--json'], list(rows));
    expect(await j.promise).toBe(0);
    expect(JSON.parse(j.logs[0])).toMatchObject({ ok: true, details: { sentinel: { sentinelId: 'abc111' }, dryRun: true } });
  });

  it('stop sends DELETE for the matched id and says no task was cancelled; needs an id', async () => {
    const r = run(['stop', 'abc1'], (c) => (c.method === 'DELETE' ? { status: 200, body: { ok: true } } : { status: 200, body: { sentinels: [row('abc111')], disabled: false } }));
    expect(await r.promise).toBe(0);
    expect(r.calls.at(-1)).toMatchObject({ method: 'DELETE', url: 'http://127.0.0.1:4999/api/sentinels/abc111' });
    expect(r.logs.join('')).toContain('No task was cancelled');
    expect(await run(['stop'], list([])).promise).toBe(2);
  });

  it('needs a known subcommand', async () => {
    expect(await run([], list([])).promise).toBe(2);
    expect(await run(['wat'], list([])).promise).toBe(2);
  });
});
