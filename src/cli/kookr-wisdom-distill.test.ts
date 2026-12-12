// Tests for the production blind checker of the weekly wisdom distillation
// (issue #4316, slice M3): which model it picks, that it fails closed, and that
// the HTTP request carries only the four fields of the entry. No network: the
// OpenRouter client runs against a stubbed fetch.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BlindChecker } from '../core/wisdom-distill/gate.js';
import { buildPool } from '../core/wisdom-distill/sources.js';
import { CHECKER_MODELS, openRouterChecker, productionSources, runWisdomDistillCli, shimWisdomRunner } from './kookr-wisdom-distill.js';

const PAYLOAD = { claim: 'c', applies_when: 'a', fails_when: 'f', opposite: { text: 't', cue: 'q' } };

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetch(respond: (body: unknown) => Response): Array<{ url: string; body: Record<string, unknown> }> {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ url: String(url), body });
    return respond(body);
  }));
  return calls;
}

const ok = (content: string) => new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }), { status: 200, headers: { 'content-type': 'application/json' } });

describe('openRouterChecker', () => {
  it('is unavailable without a key', () => {
    expect(openRouterChecker({})('anthropic')).toEqual({ unavailable: expect.stringContaining('no OpenRouter key') });
  });

  it('picks DeepSeek, is unavailable for a DeepSeek drafter, and ignores KOOKR_LLM_MODEL', () => {
    const env = { OPENROUTER_API_KEY: 'k', KOOKR_LLM_MODEL: 'anthropic/claude-sonnet-5-5' };
    expect((openRouterChecker(env)('anthropic') as BlindChecker).model).toBe('deepseek/deepseek-v4.1-flash-1017');
    expect((openRouterChecker(env)('openai') as BlindChecker).model).toBe('deepseek/deepseek-v4.1-flash-1017');
    expect(openRouterChecker(env)('deepseek')).toEqual({ unavailable: 'no checker model of a family other than deepseek' });
    for (const c of CHECKER_MODELS) expect(c.family).not.toBe('anthropic');
  });

  it('sends only claim, applies_when, fails_when and opposite, to the fixed model', async () => {
    const calls = stubFetch(() => ok('{"verdict":"keep","reason":"general"}'));
    const checker = openRouterChecker({ OPENROUTER_API_KEY: 'k', KOOKR_LLM_MODEL: 'other/model' })('anthropic') as BlindChecker;
    expect(await checker.check(PAYLOAD)).toEqual({ verdict: 'keep', reason: 'general' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.model).toBe('deepseek/deepseek-v4.1-flash-1017');
    const messages = calls[0]!.body.messages as Array<{ role: string; content: string }>;
    const user = messages.find((m) => m.role === 'user')!;
    const sent = JSON.parse(user.content) as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual(['applies_when', 'claim', 'fails_when', 'opposite']);
    expect(Object.keys(sent.opposite as object).sort()).toEqual(['cue', 'text']);
  });

  it('a refused key or a missing model is "unavailable"; a server error is transient', async () => {
    stubFetch(() => new Response('{"error":"no"}', { status: 401 }));
    let checker = openRouterChecker({ OPENROUTER_API_KEY: 'k' })('anthropic') as BlindChecker;
    expect(await checker.check(PAYLOAD)).toEqual({ error: 'unavailable', detail: 'auth' });

    stubFetch(() => new Response('{"error":"bad model"}', { status: 400 }));
    checker = openRouterChecker({ OPENROUTER_API_KEY: 'k' })('anthropic') as BlindChecker;
    expect(await checker.check(PAYLOAD)).toEqual({ error: 'unavailable', detail: 'client_4xx' });

    stubFetch(() => new Response('{"error":"busy"}', { status: 503 }));
    checker = openRouterChecker({ OPENROUTER_API_KEY: 'k' })('anthropic') as BlindChecker;
    expect(await checker.check(PAYLOAD)).toMatchObject({ error: 'transient' });
  });
});

// The production wiring, against fake `kb`, `nb` and `wisdom` binaries that print
// the shapes the real tools print (checked by hand against kb ls --format=json
// --long, nb path --json, nb show <shelves> --json and nb path --usage --json).
describe('production wiring', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  function sandbox(opts: { kbOut?: string; nbShow?: string } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'kookr-distill-wiring-'));
    dirs.push(root);
    const bin = join(root, 'bin');
    const kbRoot = join(root, 'kb');
    const notebooks = join(root, 'notebooks');
    mkdirSync(bin); mkdirSync(join(kbRoot, 'agent-task-lessons'), { recursive: true }); mkdirSync(join(kbRoot, '_wisdom')); mkdirSync(notebooks);
    writeFileSync(join(kbRoot, 'agent-task-lessons', 'lesson-a.md'), '## Mistake\nTrusted a cached build.\n');
    writeFileSync(join(kbRoot, '_wisdom', 'gates.md'), '---\nstatus: active\n---\n# Gates recur\n');
    writeFileSync(join(notebooks, 'code-review.md'), '');
    writeFileSync(join(notebooks, 'code-review@some-repo.md'), '');
    writeFileSync(join(notebooks, '.hidden.md'), '');
    const kbListing = opts.kbOut ?? JSON.stringify({ schemaVersion: 'kb.ls.v1', knowledgeBases: ['agent-task-lessons'], prefix: null, documents: [
      { knowledgeBase: 'agent-task-lessons', path: 'lesson-a.md', tier: null, status: null, type: null, mtime: '2026-11-20T00:00:00.000Z' },
    ] });
    writeFileSync(join(bin, 'kb'), `#!/bin/sh\n[ "$1 $2 $3 $4" = "ls agent-task-lessons --format=json --long" ] || { echo "unexpected: $*" >&2; exit 2; }\ncat <<'JSON'\n${kbListing}\nJSON\n`);
    chmodSync(join(bin, 'kb'), 0o755);
    const usage = join(notebooks, '.nb-usage.log');
    writeFileSync(usage, '2026-11-20T10:00:00Z\tcode-review\tadd\tok\t5\ttask-1\taa0001\n');
    const show = opts.nbShow ?? JSON.stringify([{ role: 'code-review', shelf: 'code-review', description: 'd', entries: [{ id: 'aa0001', score: 5, text: 'Read the whole diff first.', key: 'k' }] }]);
    const nbBin = join(root, 'nb.js');
    writeFileSync(nbBin, `const a = process.argv.slice(2).join(' ');
if (a === 'path --json') console.log(JSON.stringify({ dir: ${JSON.stringify(notebooks)}, shelf: null, path: null }));
else if (a === 'path --usage --json') console.log(JSON.stringify({ dir: ${JSON.stringify(notebooks)}, shelf: null, path: ${JSON.stringify(usage)} }));
else if (a === 'show code-review --json') console.log(${JSON.stringify(show)});
else { console.error('unexpected: ' + a); process.exit(2); }
`);
    const env = { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: root, KNOWLEDGE_BASES_ROOT_DIR: kbRoot };
    return { env, nbBin, root };
  }

  it('reads the three sources through kb, nb and the KB root, skipping project shelves', () => {
    const { env, nbBin } = sandbox();
    const pool = buildPool(productionSources(env, nbBin));
    expect(pool.errors).toEqual([]);
    expect(pool.scanned).toEqual({ 'agent-task-lessons': 1, notebooks: 1, _wisdom: 1 });
    expect(pool.items.map((i) => [i.ref, i.task ?? null])).toEqual([
      ['kb:agent-task-lessons/lesson-a.md', null],
      ['nb:code-review#aa0001', 'task-1'],
      ['kb:_wisdom/gates.md', null],
    ]);
  });

  it('a changed kb or nb output shape is an error in the pool, not a silently empty source', () => {
    const drifted = sandbox({ kbOut: JSON.stringify({ schemaVersion: 'kb.ls.v2', items: [] }), nbShow: JSON.stringify([{ shelf: 'code-review', notes: [] }]) });
    const pool = buildPool(productionSources(drifted.env, drifted.nbBin));
    expect(pool.errors).toEqual([
      expect.stringContaining('agent-task-lessons: kb ls agent-task-lessons: unexpected output'),
      expect.stringContaining('notebooks: nb show --json: unexpected output'),
    ]);
  });

  it('a failing kb is an error naming the command and its first line', () => {
    const { env, nbBin, root } = sandbox();
    writeFileSync(join(root, 'bin', 'kb'), '#!/bin/sh\necho "kb: quarantine unreadable" >&2\nexit 3\n');
    const pool = buildPool(productionSources(env, nbBin));
    expect(pool.errors[0]).toBe('agent-task-lessons: kb ls agent-task-lessons exited 3: kb: quarantine unreadable');
  });

  it('shimWisdomRunner runs the wisdom bin with the store, exit code, output and the per-call store override', () => {
    const root = mkdtempSync(join(tmpdir(), 'kookr-distill-wisdom-'));
    dirs.push(root);
    const bin = join(root, 'wisdom.js');
    writeFileSync(bin, `console.log(JSON.stringify({ argv: process.argv.slice(2), dir: process.env.KOOKR_WISDOM_DIR }));
if (process.argv[2] === 'fail') { console.error('boom'); process.exit(4); }
`);
    const runner = shimWisdomRunner(bin, { HOME: root, KOOKR_WISDOM_DIR: join(root, 'store') });
    expect(runner.storeDir).toBe(join(root, 'store'));
    const ok = runner.run(['list', '--json']);
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.out)).toEqual({ argv: ['list', '--json'], dir: join(root, 'store') });
    expect(JSON.parse(runner.run(['validate'], { storeDir: join(root, 'copy') }).out).dir).toBe(join(root, 'copy'));
    expect(runner.run(['fail'])).toMatchObject({ code: 4, err: 'boom\n' });
  });

  it('collect records KOOKR_TASK_ID in the lock, so a retried collect of that task can take it back', async () => {
    const { env, nbBin, root } = sandbox();
    const wisdomBin = join(root, 'wisdom.js');
    writeFileSync(wisdomBin, 'console.log("[]");\n');
    const reportsDir = join(root, 'reports');
    const io = { env: { ...env, KOOKR_WISDOM_REPORTS_DIR: reportsDir, KOOKR_TASK_ID: 'task-77' }, wisdomBin, nbBin, out: { log: () => undefined }, err: { error: () => undefined } };
    expect(await runWisdomDistillCli(['collect', '--dry-run'], io)).toBe(0);
    expect(JSON.parse(readFileSync(join(reportsDir, '.distill.lock'), 'utf8')).task).toBe('task-77');
    expect(await runWisdomDistillCli(['collect', '--dry-run'], io)).toBe(0); // the same task again
    expect(await runWisdomDistillCli(['collect', '--dry-run'], { ...io, env: { ...io.env, KOOKR_TASK_ID: 'task-78' } })).toBe(3);
  });
});
