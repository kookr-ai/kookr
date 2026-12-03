// Tests for lesson-trial.mjs: enrollment, arms, triggers, caps, fail-open and
// the real .sh wrapper, against a mock retriever on a local port.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { armFor, eligible, handle, renderBlock, shelvesShown, step } from './lesson-trial.mjs';

const HOOK = join(import.meta.dirname, 'lesson-trial.sh');
let server; let url; const requests = [];
let reply = (body) => ({ ranker_version: 'test-v1', lessons: Array.from({ length: body.k }, (_, i) => ({ id: `s#${requests.length}-${i}`, shelf: 'shelf-a', text: `lesson ${i}`, score: 1 - i / 10 })) });

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw); requests.push(body);
      const out = reply(body);
      if (out === null) { res.statusCode = 500; res.end('{}'); return; }
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(out));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}/retrieve`;
});
afterAll(() => server.close());

let dir;
const NOW = Date.parse('2026-12-04T12:00:00Z');
function config(over = {}) {
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ enabled: true, retrieverUrl: url, salt: 's', holdoutShare: 0, pInject: 1,
    startsAt: '2026-12-04T00:00:00Z', endsAt: '2026-12-14T00:00:00Z', maxTasks: 200, ...over }));
}
const env = (taskId = 'task-1') => ({ KOOKR_TASK_ID: taskId, KOOKR_REPO_SLUG: 'org-repo', KOOKR_LESSON_TRIAL_DIR: dir, HOME: dir });
const prompt = (text) => ({ hook_event_name: 'UserPromptSubmit', session_id: 'sess', prompt: text });
const tool = (name, input = {}, extra = {}) => ({ hook_event_name: 'PostToolUse', session_id: 'sess', tool_name: name, tool_input: input, tool_use_id: `t${Math.random()}`, ...extra });
const events = () => (existsSync(join(dir, 'events.jsonl')) ? readFileSync(join(dir, 'events.jsonl'), 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lesson-trial-'));
  requests.length = 0;
  reply = (body) => ({ ranker_version: 'test-v1', lessons: Array.from({ length: body.k }, (_, i) => ({ id: `s#${requests.length}-${i}`, shelf: 'shelf-a', text: `lesson ${i}`, score: 1 - i / 10 })) });
  return () => rmSync(dir, { recursive: true, force: true });
});

describe('lesson-trial', () => {
  it('does nothing without a config, outside a Kookr task, or for a subagent', async () => {
    expect(await handle(prompt('fix the parser bug in src/x.ts'), env(), NOW)).toBeNull();
    config();
    expect(await handle(prompt('fix the parser bug'), { ...env(), KOOKR_TASK_ID: '' }, NOW)).toBeNull();
    expect(await handle({ ...prompt('fix the parser bug'), agent_id: 'sub-1' }, env(), NOW)).toBeNull();
    expect(requests).toHaveLength(0);
  });

  it('shows launch lessons in arm I when the coin says so, wrapped in markers, and logs the point', async () => {
    config();
    const out = await handle(prompt('Fix the parser bug in src/x.ts'), env(), NOW, () => 0);
    expect(out).toMatch(/^<kookr-lessons>\n/);
    expect(out).toMatch(/<\/kookr-lessons>$/);
    expect(out).toContain('- (shelf-a) lesson 0');
    expect(requests[0]).toMatchObject({ query: 'Fix the parser bug in src/x.ts', repoSlug: 'org-repo', k: 4 });
    const [e] = events();
    expect(e).toMatchObject({ taskId: 'task-1', trigger: 'T0', arm: 'I', p_inject: 1, eligible: true, coin: 1, delivered: true, ranker_version: 'test-v1' });
    expect(e.lesson_ids).toHaveLength(4);
  });

  it('logs but never shows lessons in the holdout arm', async () => {
    config({ holdoutShare: 1 });
    expect(await handle(prompt('Fix the parser bug'), env(), NOW, () => 0)).toBeNull();
    expect(events()[0]).toMatchObject({ arm: 'C', p_inject: 0, coin: null, delivered: false, eligible: true });
    expect(events()[0].lesson_ids).toHaveLength(4);
  });

  it('logs the would-be lessons when the coin says no', async () => {
    config({ pInject: 0.5 });
    expect(await handle(prompt('Fix the parser bug'), env(), NOW, () => 0.9)).toBeNull();
    expect(events()[0]).toMatchObject({ coin: 0, delivered: false });
    expect(events()[0].lesson_ids).toHaveLength(4);
  });

  it('enrolls only tasks whose first prompt arrives while the trial is open, up to maxTasks', async () => {
    config({ maxTasks: 1 });
    expect(await handle(tool('Read', { file_path: 'a' }), env('old-task'), NOW)).toBeNull();
    expect(await handle(prompt('a later prompt for the old task'), env('old-task'), NOW)).toBeNull();
    expect(await handle(prompt('Fix the parser bug'), env('early'), Date.parse('2026-12-03T00:00:00Z'))).toBeNull();
    expect(await handle(prompt('Fix the parser bug'), env('t-a'), NOW, () => 0)).not.toBeNull();
    expect(await handle(prompt('Fix the parser bug'), env('t-b'), NOW, () => 0)).toBeNull();
    expect(readFileSync(join(dir, 'enrolled.jsonl'), 'utf-8').trim().split('\n')).toHaveLength(1);
  });

  it('stops at once when an OFF file exists', async () => {
    config(); writeFileSync(join(dir, 'OFF'), '');
    expect(await handle(prompt('Fix the parser bug'), env(), NOW, () => 0)).toBeNull();
    expect(events()).toHaveLength(0);
  });

  it('fails open and logs the error when the retriever is down', async () => {
    config({ retrieverUrl: 'http://127.0.0.1:9/retrieve', timeoutMs: 300 });
    expect(await handle(prompt('Fix the parser bug'), env(), NOW, () => 0)).toBeNull();
    expect(events()[0]).toMatchObject({ delivered: false });
    expect(events()[0].error).toBeTruthy();
  });

  it('fires mid-session triggers with the gap and cap rules, and passes opened shelves and shown lessons as exclusions', async () => {
    config({ maxMidInjections: 2 });
    await handle(prompt('Fix the parser bug'), env(), NOW, () => 0);
    await handle(tool('Bash', { command: 'nb show code-review@org-repo' }), env(), NOW, () => 0);
    for (let i = 0; i < 9; i += 1) await handle(tool('Read', { file_path: `f${i}` }), env(), NOW, () => 0);
    expect(await handle(tool('Edit', { file_path: 'src/x.ts' }), env(), NOW, () => 0)).toContain('<kookr-lessons>');
    const mid = requests.at(-1);
    expect(mid.excludeShelves).toEqual(['code-review@org-repo']);
    expect(mid.excludeLessonIds).toHaveLength(4);
    expect(mid.query).toContain('Recent activity:');
    // the first test run is a T2 point but too close to the last injection: logged as ineligible
    expect(await handle(tool('Bash', { command: 'pnpm test' }), env(), NOW, () => 0)).toBeNull();
    expect(events().at(-1)).toMatchObject({ trigger: 'T2-test', eligible: false, delivered: false });
    for (let i = 0; i < 17; i += 1) await handle(tool('Read', { file_path: `g${i}` }), env(), NOW, () => 0);
    // call 30: periodic point, past the gap
    expect(await handle(tool('Read', { file_path: 'h' }), env(), NOW, () => 0)).toContain('<kookr-lessons>');
    expect(events().at(-1)).toMatchObject({ trigger: 'T4', call_index: 30, delivered: true });
    for (let i = 0; i < 30; i += 1) await handle(tool('Read', { file_path: `k${i}` }), env(), NOW, () => 0);
    expect(events().at(-1)).toMatchObject({ trigger: 'T4', eligible: false });
  });

  it('logs an error streak as a ghost point only', async () => {
    config();
    await handle(prompt('Fix the parser bug'), env(), NOW, () => 0);
    const fail = (c) => tool('Bash', { command: c }, { hook_event_name: 'PostToolUseFailure', error: 'Exit code 1' });
    expect(await handle(fail('make'), env(), NOW, () => 0)).toBeNull();
    expect(await handle(fail('make'), env(), NOW, () => 0)).toBeNull();
    expect(events().at(-1)).toMatchObject({ trigger: 'T3', p_inject: 0, delivered: false, eligible: true });
  });

  it('runs through the shell wrapper and prints Claude Code hook output', async () => {
    config({ startsAt: null, endsAt: null });
    const out = await new Promise((resolve) => {
      const p = spawn('bash', [HOOK], { env: { ...process.env, ...env('wrapped') } });
      let s = ''; p.stdout.on('data', (c) => { s += c; });
      p.on('close', (code) => resolve({ code, s }));
      p.stdin.end(JSON.stringify(prompt('Fix the parser bug in src/x.ts')));
    });
    expect(out.code).toBe(0);
    // the coin is random here; either way the output is valid hook JSON or nothing
    if (out.s) expect(JSON.parse(out.s).hookSpecificOutput).toMatchObject({ hookEventName: 'UserPromptSubmit' });
    expect(events()[0]).toMatchObject({ taskId: 'wrapped', trigger: 'T0' });
  });
});

describe('pure helpers', () => {
  it('assigns arms deterministically', () => {
    expect(armFor('abc', 's', 0.2)).toBe(armFor('abc', 's', 0.2));
    const share = Array.from({ length: 2000 }, (_, i) => armFor(`task-${i}`, 'salt', 0.2)).filter((a) => a === 'C').length / 2000;
    expect(share).toBeGreaterThan(0.17); expect(share).toBeLessThan(0.23);
  });
  it('finds shelves opened with nb show', () => {
    expect(shelvesShown("nb show code-review && nb show --json 'patch-author@org-repo' | head")).toEqual(['code-review', 'patch-author@org-repo']);
  });
  it('does not fire T2-edit when the first edit comes before enough reads', () => {
    const st = { prompts: 1, calls: 0, brief: 'b', window: [], opened: [], fails: [], edited: false, tested: false, shipped: false, shown: [], midInjections: 0, lastDeliveredCall: 0 };
    const cfg = { periodicEvery: 30, minReadsBeforeEdit: 5, midLessons: 2 };
    expect(step(st, { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: {} }, cfg)).toBeNull();
    expect(eligible({ ...st, calls: 5, lastDeliveredCall: 0, shown: [] }, { mid: true }, { maxMidInjections: 3, maxLessons: 8, minGapCalls: 10 })).toBe(false);
  });
  it('renders a marked block', () => {
    expect(renderBlock([{ shelf: 'a', text: 'x\ny' }])).toBe('<kookr-lessons>\n' + "Lessons from other agents' past tasks, picked for this point of your task from notebook shelves you have not opened. Apply one only if it clearly fits what you are doing; otherwise ignore it.\n- (a) x y\n</kookr-lessons>");
  });
});
