import { execFile } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { HELP_TEXT, doctorCliDeps, main } from '../../bin/kookr.js';
import { HELP_TEXT as RALPH_HELP_TEXT } from '../../bin/kookr-ralph.js';
import { HELP_TEXT as SPAWN_HELP_TEXT } from '../../bin/kookr-spawn.js';
import { HELP_TEXT as STATUS_HELP_TEXT } from '../../bin/kookr-status.js';
import { REOPEN_HELP_TEXT } from './kookr-reopen.js';
import { QUEUE_HELP_TEXT } from './kookr-queue.js';
import { BRIEF_HELP_TEXT } from './kookr-brief.js';

const execFileAsync = promisify(execFile);

function makeDeps() {
  const logs: string[] = [];
  const errors: string[] = [];
  const codes: number[] = [];
  return {
    out: {
      log: (msg: string) => logs.push(msg),
      error: (msg: string) => errors.push(msg),
    },
    err: { error: (msg: string) => errors.push(msg) },
    exit: ((code: number) => {
      codes.push(code);
    }) as (code: number) => never,
    logs,
    errors,
    codes,
  };
}

describe('kookr dispatcher', () => {
  it('prints root help', async () => {
    const deps = makeDeps();
    await main({ argv: ['--help'], env: {}, out: deps.out, err: deps.err, exit: deps.exit });
    expect(deps.codes).toEqual([0]);
    expect(deps.logs).toEqual([HELP_TEXT]);
  });

  it('dispatches spawn help through the main binary', async () => {
    const deps = makeDeps();
    await main({ argv: ['spawn', '--help'], env: {}, out: deps.out, err: deps.err, exit: deps.exit });
    expect(deps.codes).toEqual([0]);
    expect(deps.logs).toEqual([SPAWN_HELP_TEXT]);
    expect(deps.errors).toEqual([]);
  });

  it('dispatches check-verification to the classifier script (#3643)', async () => {
    const deps = makeDeps();
    await main({ argv: ['check-verification', '--help'], env: process.env, out: deps.out, err: deps.err, exit: deps.exit });
    // The script's own --help exits 0; an unknown verb would exit 2.
    expect(deps.codes).toEqual([0]);
    expect(deps.errors).toEqual([]);
  });

  it('dispatches status help through the main binary', async () => {
    const deps = makeDeps();
    await main({ argv: ['status', '--help'], env: {}, out: deps.out, err: deps.err, exit: deps.exit });
    expect(deps.codes).toEqual([0]);
    expect(deps.logs).toEqual([STATUS_HELP_TEXT]);
    expect(deps.errors).toEqual([]);
  });

  it('dispatches Ralph help through the main binary', async () => {
    const deps = makeDeps();
    await main({ argv: ['ralph', '--help'], env: {}, out: deps.out, err: deps.err, exit: deps.exit });
    expect(deps.codes).toEqual([0]);
    expect(deps.logs).toEqual([RALPH_HELP_TEXT]);
    expect(deps.errors).toEqual([]);
  });

  it('dispatches playbook without forcing process.exit (so large --json output drains)', async () => {
    // The playbook command sets process.exitCode and returns instead of calling
    // the injected exit; process.exit truncates buffered stdout mid-write, which
    // would corrupt a large `--json` listing piped to a slow consumer.
    const savedExitCode = process.exitCode;
    const deps = makeDeps();
    try {
      await main({ argv: ['playbook', '--help'], env: {}, out: deps.out, err: deps.err, exit: deps.exit });
      expect(deps.codes).toEqual([]); // natural exit path — injected exit not called
      expect(deps.logs.join('\n')).toContain('kookr playbook list');
      expect(deps.errors).toEqual([]);
    } finally {
      process.exitCode = savedExitCode;
    }
  });

  it('dispatches reopen help through the main binary (#3671)', async () => {
    const deps = makeDeps();
    try {
      await main({ argv: ['reopen', '--help'], env: {}, out: deps.out, err: deps.err, exit: deps.exit });
      expect(deps.codes).toEqual([0]);
      expect(deps.logs).toEqual([REOPEN_HELP_TEXT]);
      expect(deps.errors).toEqual([]);
    } finally {
      process.exitCode = undefined;
    }
  });

  it('passes a non-zero reopen exit code through to exit (#3914)', async () => {
    const deps = makeDeps();
    try {
      // Two task ids is a usage error, decided before any server lookup.
      await main({ argv: ['reopen', 't-1', 't-2'], env: {}, out: deps.out, err: deps.err, exit: deps.exit });
      expect(deps.codes).toEqual([2]);
      expect(deps.errors.join('\n')).toContain('expected one <taskId>');
    } finally {
      process.exitCode = undefined;
    }
  });

  it('dispatches queue help through the main binary (#3933)', async () => {
    const deps = makeDeps();
    try {
      await main({ argv: ['queue', '--help'], env: {}, out: deps.out, err: deps.err, exit: deps.exit });
      expect(deps.codes).toEqual([0]);
      expect(deps.logs).toEqual([QUEUE_HELP_TEXT]);
      expect(deps.errors).toEqual([]);
    } finally {
      process.exitCode = undefined;
    }
  });

  it('dispatches brief help through the main binary (#3931)', async () => {
    const deps = makeDeps();
    try {
      await main({ argv: ['brief', '--help'], env: {}, out: deps.out, err: deps.err, exit: deps.exit });
      expect(deps.codes).toEqual([0]);
      expect(deps.logs).toEqual([BRIEF_HELP_TEXT]);
      expect(deps.errors).toEqual([]);
    } finally {
      process.exitCode = undefined;
    }
  });

  it('dispatches `queue` to the ready-queue CLI, not to queue-feeder (#3933)', async () => {
    const deps = makeDeps();
    try {
      await main({ argv: ['queue', 'wat'], env: {}, out: deps.out, err: deps.err, exit: deps.exit });
      expect(deps.codes).toEqual([2]);
      expect(deps.errors.join('\n')).toContain('kookr queue: unknown subcommand: wat');
    } finally {
      process.exitCode = undefined;
    }
  });

  it('rejects unknown subcommands instead of starting the server', async () => {
    const deps = makeDeps();
    await main({ argv: ['wat'], env: {}, out: deps.out, err: deps.err, exit: deps.exit });
    expect(deps.codes).toEqual([2]);
    expect(deps.errors.join('\n')).toContain('Unknown command: wat');
  });

  it('asks doctor to load the server .env for the real environment only', () => {
    const out = makeDeps().out;
    expect(doctorCliDeps({ env: process.env, out, cwd: '/work' })).toEqual({
      env: process.env,
      out,
      cwd: '/work',
      loadServerEnv: true,
    });
    // An injected environment (tests, embedding callers) must stay untouched.
    expect(doctorCliDeps({ env: {}, out, cwd: '/work' }).loadServerEnv).toBe(false);
  });

  it('dispatches doctor help through the main binary', async () => {
    const deps = makeDeps();
    await main({ argv: ['doctor', '--help'], env: {}, out: deps.out, err: deps.err, exit: deps.exit });
    expect(deps.codes).toEqual([0]);
    expect(deps.logs.join('\n')).toContain('kookr doctor');
    expect(deps.errors).toEqual([]);
  });

  it.each([
    [['--help'], 'kookr - local AI agent supervisor'],
    [['spawn', '--help'], 'kookr spawn'],
    [['status', '--help'], 'kookr status'],
    [['doctor', '--help'], 'kookr doctor'],
    [['ralph', '--help'], 'kookr ralph'],
    [['completion', 'bash'], 'complete -F _kookr kookr'],
  ])('prints command output through bin/kookr.js %s', async (argv, helpNeedle) => {
    const { stdout, stderr } = await execFileAsync(process.execPath, ['bin/kookr.js', ...argv], {
      cwd: process.cwd(),
    });
    expect(stderr).toBe('');
    expect(stdout).toContain(helpNeedle);
  });

  // Guards issue #3048: the root help once advertised --json for only 7 commands
  // while ~22 subcommands had gained the flag. This derives the authoritative set
  // of --json-capable commands straight from source and checks it against the help
  // sentence in both directions, so the sentence cannot silently drift out of date
  // again (a new --json command that goes unlisted, or a listed command that loses
  // the flag).
  it('advertises --json for every command that implements the envelope', () => {
    // Command implementations that actually parse a --json flag live in two
    // places: TypeScript under src/cli/kookr-*.ts and the hand-written
    // JS entry points under bin/kookr-*.js. Real envelope commands parse the
    // flag one of three ways: `x === '--json'`, `case '--json'`, or
    // `argv.includes('--json')` (either quote style). Files that only list
    // '--json' in a flag registry (completion) or a comment are not matched.
    // A command that parsed the flag some fourth way (e.g. `argv.indexOf`) would
    // escape this scan; the three idioms below are the only ones in use today.
    const JSON_PARSE = /(===|case|includes\()\s*['"]--json['"]/;
    const sources: Array<{ dir: string; ext: string }> = [
      { dir: 'src/cli', ext: '.ts' },
      { dir: 'bin', ext: '.js' },
    ];

    const commandWords = new Set<string>();
    for (const { dir, ext } of sources) {
      const abs = join(process.cwd(), dir);
      for (const name of readdirSync(abs)) {
        if (!name.startsWith('kookr-') || !name.endsWith(ext)) continue;
        if (name.endsWith(`.test${ext}`) || name.endsWith('.d.ts')) continue;
        const body = readFileSync(join(abs, name), 'utf8');
        if (!JSON_PARSE.test(body)) continue;
        // kookr-ops-digest.ts backs both `ops digest` and `ops timers`; the
        // help lists them under the shared `ops` word.
        const word = name.slice('kookr-'.length, -ext.length).replace(/^ops-digest$/, 'ops');
        commandWords.add(word);
      }
    }

    // The --json capability sentence spans from "Use --json" to its first period.
    // The command list has no internal period, so this captures the whole list.
    const sentence = HELP_TEXT.match(/Use --json[\s\S]*?\./)?.[0] ?? '';
    expect(sentence).not.toBe('');

    // Everything after the colon is the comma-separated command list. Tokenise on
    // word boundaries (splitting `ops digest` and `drain/resume` into their parts)
    // so matching is exact rather than a loose substring test.
    const listPart = sentence.split(':').slice(1).join(':');
    const advertised = new Set(
      listPart
        .toLowerCase()
        .split(/[\s,./]+/)
        .filter((token) => token && token !== 'and'),
    );

    // Sub-forms/aliases of a detected command that appear as their own words in
    // the list (`ops digest`/`ops timers` → ops, `resume` → drain). Consulted only
    // by the reverse check, so a new unregistered sub-form fails loudly.
    const EXPANSIONS = new Set<string>(['digest', 'timers', 'resume']);

    // Floor guard: catches a scan that silently finds nothing (wrong dir, broken
    // regex), which would otherwise make both checks below pass vacuously.
    expect(commandWords.size).toBeGreaterThan(15);

    // Forward: every --json-capable command is advertised.
    const missing = [...commandWords].filter((word) => !advertised.has(word)).sort();
    expect(missing).toEqual([]);

    // Reverse: every advertised command word maps to a real --json command (or a
    // known sub-form of one), so a stale entry cannot linger after a command drops
    // the flag or is renamed.
    const stale = [...advertised]
      .filter((word) => !commandWords.has(word) && !EXPANSIONS.has(word))
      .sort();
    expect(stale).toEqual([]);
  });

  it('dispatches subcommand JSON help through the main binary', async () => {
    const { stdout, stderr } = await execFileAsync(process.execPath, ['bin/kookr.js', 'status', '--json', '--help'], {
      cwd: process.cwd(),
    });
    const envelope = JSON.parse(stdout);
    expect(stderr).toBe('');
    expect(envelope).toMatchObject({
      ok: true,
      code: 'OK',
      message: 'Help',
    });
    expect(envelope.details.help).toContain('kookr status');
  });
});

describe('kookr push test', () => {
  const run = async (env: Record<string, string>, fetchImpl: () => Promise<unknown>) => {
    const fetchSpy = vi.fn(fetchImpl);
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const deps = makeDeps();
      await main({ argv: ['push', 'test', 'device-1'], env, out: deps.out, err: deps.err, exit: deps.exit });
      return { ...deps, fetchSpy };
    } finally {
      vi.unstubAllGlobals();
    }
  };

  it('names the relay and the network reason when the relay cannot be reached', async () => {
    const refused = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) });
    const r = await run({ KOOKR_RELAY_URL: 'http://127.0.0.1:9' }, () => Promise.reject(refused));
    expect(r.codes).toEqual([1]);
    const text = r.errors.join('\n');
    expect(text).toContain('could not reach the relay at http://127.0.0.1:9 (ECONNREFUSED)');
    expect(text).toContain('KOOKR_RELAY_URL');
  });

  it('says the relay did not answer when the request times out', async () => {
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    const r = await run({ KOOKR_RELAY_URL: 'http://relay.example' }, () => Promise.reject(timeout));
    expect(r.codes).toEqual([1]);
    expect(r.errors.join('\n')).toContain('could not reach the relay at http://relay.example (no answer within 10s)');
  });

  it('rejects a relay URL that is not a URL as a usage error, without a request', async () => {
    const r = await run({ KOOKR_RELAY_URL: 'not a url' }, () => Promise.reject(new Error('unreachable')));
    expect(r.codes).toEqual([2]);
    expect(r.errors.join('\n')).toContain('KOOKR_RELAY_URL is not a valid URL: not a url');
    expect(r.fetchSpy).not.toHaveBeenCalled();
  });

  it('still reports a delivered push and sends the admin token and a time limit', async () => {
    const r = await run(
      { KOOKR_RELAY_URL: 'http://relay.example', KOOKR_RELAY_ADMIN_TOKEN: 'admin-tok' },
      () => Promise.resolve(new Response(JSON.stringify({ result: 'delivered', statusCode: 201 }), { status: 200 })),
    );
    expect(r.codes).toEqual([0]);
    expect(r.logs).toEqual(['Push test delivered for device-1', 'statusCode=201']);
    const [url, init] = r.fetchSpy.mock.calls[0] as unknown as [URL, RequestInit & { headers: Record<string, string> }];
    expect(String(url)).toBe('http://relay.example/relay/admin/push/test');
    expect(init.headers.authorization).toBe('Bearer admin-tok');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('keeps exit 1 with the HTTP status when the relay refuses', async () => {
    const r = await run({ KOOKR_RELAY_URL: 'http://relay.example' }, () => Promise.resolve(new Response('{"error":"nope"}', { status: 403 })));
    expect(r.codes).toEqual([1]);
    expect(r.errors.join('\n')).toContain('Push test failed: HTTP 403 {"error":"nope"}');
  });
});

// Issue #4358: `kookr drain --help` used to POST /api/admin/drain and cordon
// the live node. Help and unknown arguments must never reach the server.
describe('kookr drain / resume dispatch', () => {
  it.each([[['drain', '--help']], [['resume', '-h']]])('%j prints usage and exits 0 without a request', async (argv) => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const deps = makeDeps();
      await main({ argv, env: { KOOKR_PORT: '4800' }, out: deps.out, err: deps.err, exit: deps.exit });
      expect(deps.codes).toEqual([0]);
      expect(deps.logs.join('\n')).toContain('Usage: kookr <drain|resume|drain status> [--json]');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([[['drain', 'statu']], [['resume', '--force']]])('%j exits non-zero without a request', async (argv) => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const deps = makeDeps();
      await main({ argv, env: { KOOKR_PORT: '4800' }, out: deps.out, err: deps.err, exit: deps.exit });
      expect(deps.codes).toEqual([2]);
      expect(deps.errors.join('\n')).toContain('Unknown argument(s)');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('deprecated standalone aliases', () => {
  it.each([
    ['bin/kookr-spawn.js', '`kookr-spawn` is deprecated; use `kookr spawn`.', 'kookr spawn'],
    ['bin/kookr-status.js', '`kookr-status` is deprecated; use `kookr status`.', 'kookr status'],
    ['bin/kookr-ralph.js', '`kookr-ralph` is deprecated; use `kookr ralph`.', 'kookr ralph'],
  ])('%s warns and still prints help', async (script, warning, helpNeedle) => {
    const { stdout, stderr } = await execFileAsync(process.execPath, [script, '--help'], {
      cwd: process.cwd(),
    });
    expect(stderr).toContain(warning);
    expect(stdout).toContain(helpNeedle);
  });

  it.each([
    ['bin/kookr-spawn.js', 'kookr spawn'],
    ['bin/kookr-status.js', 'kookr status'],
    ['bin/kookr-ralph.js', 'kookr ralph'],
  ])('%s suppresses the deprecation warning in JSON mode', async (script, helpNeedle) => {
    const { stdout, stderr } = await execFileAsync(process.execPath, [script, '--json', '--help'], {
      cwd: process.cwd(),
    });
    const envelope = JSON.parse(stdout);
    expect(stderr).toBe('');
    expect(envelope).toMatchObject({ ok: true, code: 'OK' });
    expect(envelope.details.help).toContain(helpNeedle);
  });
});
