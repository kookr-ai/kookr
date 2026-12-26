import { describe, it, expect } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assembleTaskContext,
  decideInjection,
  formatGateDebugEcho,
  formatInjectedContext,
  nextTurnId,
  parseKbSearchResponse,
  runKbContextInjection,
  stripPlaybookContextHeader,
  stripKookrPromptEnvelope,
  type KbSearchExec,
  type TurnIdFsDeps,
} from './kb-context-injection.js';
import { runHook } from './kb-context-injection-hook.js';
import {
  RELEVANCE_GATE_SCHEMA_VERSION,
  RelevanceGateSchemaError,
  type RelevanceGateVerdict,
} from './relevance-gate-schema.js';

// --- builders ---------------------------------------------------------------

function verdict(overrides: Partial<RelevanceGateVerdict> = {}): RelevanceGateVerdict {
  return {
    schema_version: RELEVANCE_GATE_SCHEMA_VERSION,
    state: 'injected',
    low_confidence: false,
    input_count: 3,
    output_count: 2,
    dropped: [],
    judge: { status: 'succeeded' },
    empty_verdict_enabled: true,
    ...overrides,
  };
}

function searchPayload(
  verdictOverrides: Partial<RelevanceGateVerdict>,
  results: unknown[],
): string {
  return JSON.stringify({ results, gate_verdict: verdict(verdictOverrides) });
}

function execReturning(stdout: string, exitCode = 0): (args: string[]) => Promise<KbSearchExec> {
  return async () => ({ stdout, stderr: '', exitCode });
}

// --- assembleTaskContext ----------------------------------------------------

describe('assembleTaskContext', () => {
  it('stamps the turn id and includes the prompt', () => {
    const ctx = assembleTaskContext({ prompt: 'how does X work', turnId: 7 });
    expect(ctx).toContain('[kookr-turn 7]');
    expect(ctx).toContain('Current request: how does X work');
  });

  it('hard-truncates to 2000 chars (RFC §1)', () => {
    const ctx = assembleTaskContext({ prompt: 'x'.repeat(5000), turnId: 1 });
    expect(ctx.length).toBe(2000);
  });
});

// --- nextTurnId -------------------------------------------------------------

describe('stripPlaybookContextHeader', () => {
  const HEADER =
    '> _Kookr playbook context — you are executing the **Deploy** playbook '
    + '(scope: project). Its definition file is at `/path/to/.kookr/playbooks/deploy.md`. '
    + 'If asked to modify this playbook, edit that file._';

  it('drops a leading playbook context header so the body remains', () => {
    expect(stripPlaybookContextHeader(`${HEADER}\n\nShip the release now.`)).toBe(
      'Ship the release now.',
    );
  });

  it('leaves a prompt without a header untouched', () => {
    const plain = 'how does atomic save work';
    expect(stripPlaybookContextHeader(plain)).toBe(plain);
  });

  it('falls back to the original prompt when only the header is present', () => {
    const headerOnly = `${HEADER}\n\n`;
    expect(stripPlaybookContextHeader(headerOnly)).toBe(headerOnly);
  });

  it('drops a single-line playbook context header that includes a default-branch drift warning', () => {
    const headerWithDrift =
      '> _Kookr playbook context — you are executing the **Deploy** playbook '
      + '(scope: project). Its definition file is at `/path/to/.kookr/playbooks/deploy.md`. '
      + 'If asked to modify this playbook, edit that file. '
      + "Warning: this checkout's copy differs from origin/main (checkout is on `feat-old`), 2 commits behind; "
      + 'read the current copy with `git show origin/main:.kookr/playbooks/deploy.md` before following it._';
    expect(stripPlaybookContextHeader(`${headerWithDrift}\n\nShip the release now.`)).toBe(
      'Ship the release now.',
    );
  });
});

describe('stripKookrPromptEnvelope', () => {
  const GUARDRAIL =
    'You are currently in the main checkout `/repo` on branch `feat-x`. Do NOT commit to main.\n'
    + "- Refresh the remote base first: `git fetch origin 'main'`.\n"
    + "- Create one: `git worktree add ../x -b feat-x 'origin/main'`.\n";
  const HEADER =
    '> _Kookr playbook context — you are executing the **Deploy** playbook '
    + '(scope: project). Its definition file is at `/path/to/deploy.md`._';
  const TASK = 'How should the supervisor recover a task after an exhausted review loop?';

  it('strips the full envelope (pasted_content + guardrail + playbook header)', () => {
    const wrapped = `\n\n<pasted_content id="af43">\n${GUARDRAIL}\n${HEADER}\n\n${TASK}`;
    expect(stripKookrPromptEnvelope(wrapped)).toBe(TASK);
  });

  it('strips the guardrail when no playbook header follows', () => {
    expect(stripKookrPromptEnvelope(`${GUARDRAIL}\n${TASK}`)).toBe(TASK);
  });

  it('strips a lone pasted_content wrapper', () => {
    expect(stripKookrPromptEnvelope(`<pasted_content id="x">\n${TASK}`)).toBe(TASK);
  });

  it('leaves a plain prompt untouched', () => {
    expect(stripKookrPromptEnvelope(TASK)).toBe(TASK);
  });

  it('never yields an empty query for a boilerplate-only prompt (fallback)', () => {
    // Guardrail with no body after the blank line: the guardrail capture is
    // empty, so the strip keeps the pre-strip text rather than emptying it.
    const boilerplateOnly = `${GUARDRAIL}\n`;
    expect(stripKookrPromptEnvelope(boilerplateOnly).trim()).not.toBe('');
  });
});

describe('nextTurnId', () => {
  it('increments monotonically per session', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kookr-turn-'));
    expect(await nextTurnId('sess-a', dir)).toBe(1);
    expect(await nextTurnId('sess-a', dir)).toBe(2);
    expect(await nextTurnId('sess-a', dir)).toBe(3);
  });

  it('tracks sessions independently', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kookr-turn-'));
    expect(await nextTurnId('sess-a', dir)).toBe(1);
    expect(await nextTurnId('sess-b', dir)).toBe(1);
    expect(await nextTurnId('sess-a', dir)).toBe(2);
  });

  it('resets to 1 on a corrupt counter file', async () => {
    const deps: TurnIdFsDeps = {
      readFileImpl: async () => 'not-a-number',
      writeFileImpl: async () => undefined,
      mkdirImpl: async () => undefined,
    };
    expect(await nextTurnId('s', '/state', deps)).toBe(1);
  });

  it('stays non-decreasing when the counter cannot be persisted', async () => {
    const deps: TurnIdFsDeps = {
      readFileImpl: async () => { throw new Error('ENOENT'); },
      writeFileImpl: async () => { throw new Error('EROFS'); },
      mkdirImpl: async () => { throw new Error('EROFS'); },
    };
    const first = await nextTurnId('s', '/state', deps);
    const second = await nextTurnId('s', '/state', deps);
    expect(first).toBe(1);
    expect(second).toBeGreaterThanOrEqual(first);
  });
});

// --- parseKbSearchResponse --------------------------------------------------

describe('parseKbSearchResponse', () => {
  it('parses results and validates gate_verdict', () => {
    const parsed = parseKbSearchResponse(searchPayload({}, [
      { source: 'kb/a.md', content: 'alpha content' },
      { path: 'kb/b.md', text: 'beta content' },
    ]));
    expect(parsed.gateVerdict.state).toBe('injected');
    expect(parsed.results).toEqual([
      { source: 'kb/a.md', content: 'alpha content' },
      { source: 'kb/b.md', content: 'beta content' },
    ]);
  });

  it('throws on non-JSON output', () => {
    expect(() => parseKbSearchResponse('kb: error')).toThrow(/did not return JSON/);
  });

  it('throws RelevanceGateSchemaError on a contract break', () => {
    const wrong = JSON.stringify({ results: [], gate_verdict: { state: 'injected' } });
    expect(() => parseKbSearchResponse(wrong)).toThrow(RelevanceGateSchemaError);
    const wrongVersion = JSON.stringify({
      results: [],
      gate_verdict: { ...verdict(), schema_version: 'kb.relevance-gate.v2' },
    });
    expect(() => parseKbSearchResponse(wrongVersion)).toThrow(RelevanceGateSchemaError);
  });
});

// --- decideInjection --------------------------------------------------------

describe('decideInjection', () => {
  const item = { source: 'kb/a.md', content: 'alpha' };

  it('injects the post-gate set for an injected verdict', () => {
    const d = decideInjection({ results: [item], gateVerdict: verdict({ state: 'injected' }) });
    expect(d.inject).toBe(true);
    expect(d.items).toEqual([item]);
  });

  it('propagates low_confidence', () => {
    const d = decideInjection({
      results: [item],
      gateVerdict: verdict({ state: 'injected', low_confidence: true }),
    });
    expect(d.inject).toBe(true);
    expect(d.lowConfidence).toBe(true);
  });

  it('injects nothing on no-relevant-context', () => {
    const d = decideInjection({ results: [], gateVerdict: verdict({ state: 'no-relevant-context' }) });
    expect(d.inject).toBe(false);
    expect(d.emptyIndex).toBe(false);
  });

  it('injects nothing on empty-index but flags the absence', () => {
    const d = decideInjection({ results: [], gateVerdict: verdict({ state: 'empty-index' }) });
    expect(d.inject).toBe(false);
    expect(d.emptyIndex).toBe(true);
  });

  it('treats a bypassed verdict identically to injected', () => {
    const d = decideInjection({ results: [item], gateVerdict: verdict({ state: 'bypassed' }) });
    expect(d.inject).toBe(true);
    expect(d.items).toEqual([item]);
  });

  it('injects nothing when an injected verdict carries no results', () => {
    const d = decideInjection({ results: [], gateVerdict: verdict({ state: 'injected' }) });
    expect(d.inject).toBe(false);
  });
});

// --- formatting -------------------------------------------------------------

describe('formatInjectedContext', () => {
  it('renders a system-reminder block with the snippets', () => {
    const out = formatInjectedContext(
      { inject: true, items: [{ source: 'kb/a.md', content: 'alpha' }], lowConfidence: false, state: 'injected', emptyIndex: false },
      5,
    );
    expect(out).toContain('<system-reminder>');
    expect(out).toContain('turn 5');
    expect(out).toContain('[kb/a.md]');
    expect(out).toContain('alpha');
  });

  it('flags every snippet when low_confidence is set', () => {
    const out = formatInjectedContext(
      { inject: true, items: [{ source: 'kb/a.md', content: 'alpha' }], lowConfidence: true, state: 'injected', emptyIndex: false },
      1,
    );
    expect(out).toContain('[low-confidence]');
  });

  it('returns empty string when nothing is injected', () => {
    expect(formatInjectedContext(
      { inject: false, items: [], lowConfidence: false, state: 'no-relevant-context', emptyIndex: false },
      1,
    )).toBe('');
  });
});

describe('formatGateDebugEcho', () => {
  it('reports state, kept count, and by-stage drop counts', () => {
    const echo = formatGateDebugEcho(verdict({
      dropped: [
        { id: 'c1', stage: 'A1-score-floor', reason: 'r' },
        { id: 'c2', stage: 'B-judge', reason: 'r' },
      ],
    }));
    expect(echo).toContain('state=injected');
    expect(echo).toContain('drops(A1=1 A2=0 B=1 other=0)');
  });

  it('reports degraded=true when the judge failed', () => {
    expect(formatGateDebugEcho(verdict({ judge: { status: 'failed', reason: 'x' } })))
      .toContain('degraded=true');
  });

  it('buckets A2 drops and unrecognized stages', () => {
    const echo = formatGateDebugEcho(verdict({
      dropped: [
        { id: 'c1', stage: 'A2-distribution-knee', reason: 'r' },
        { id: 'c2', stage: 'mystery-stage', reason: 'r' },
      ],
    }));
    expect(echo).toContain('drops(A1=0 A2=1 B=0 other=1)');
  });
});

// --- runKbContextInjection (orchestration) ----------------------------------

async function tmpStateDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'kookr-kbinj-'));
}

describe('runKbContextInjection', () => {
  it('injects the gated context and echoes the verdict on an injected verdict', async () => {
    const stateDir = await tmpStateDir();
    let capturedArgs: string[] = [];
    const result = await runKbContextInjection(
      { prompt: 'how does atomic save work', sessionId: 's1' },
      {
        env: {},
        stateDir,
        execKbSearch: async (args) => {
          capturedArgs = args;
          return { stdout: searchPayload({ state: 'injected' }, [{ source: 'kb/a.md', content: 'atomic save uses a symlink swap' }]), stderr: '', exitCode: 0 };
        },
      },
    );
    expect(capturedArgs).toContain('--gate');
    expect(capturedArgs).toContain('--format=json');
    expect(capturedArgs.some((a) => a.startsWith('--task-context-file='))).toBe(true);
    expect(result.stdout).toContain('atomic save uses a symlink swap');
    expect(result.stderr).toContain('state=injected');
  });

  it('injects NOTHING on a no-relevant-context verdict', async () => {
    const result = await runKbContextInjection(
      { prompt: 'unrelated question', sessionId: 's2' },
      { env: {}, stateDir: await tmpStateDir(), execKbSearch: execReturning(searchPayload({ state: 'no-relevant-context' }, [])) },
    );
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('state=no-relevant-context');
  });

  it('injects NOTHING on an empty-index verdict and surfaces the absence', async () => {
    const result = await runKbContextInjection(
      { prompt: 'anything', sessionId: 's3' },
      { env: {}, stateDir: await tmpStateDir(), execKbSearch: execReturning(searchPayload({ state: 'empty-index' }, [])) },
    );
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('kb index is empty');
  });

  it('flags low-confidence context per snippet', async () => {
    const result = await runKbContextInjection(
      { prompt: 'weak match query', sessionId: 's4' },
      {
        env: {},
        stateDir: await tmpStateDir(),
        execKbSearch: execReturning(searchPayload({ state: 'injected', low_confidence: true }, [{ source: 'kb/a.md', content: 'maybe relevant' }])),
      },
    );
    expect(result.stdout).toContain('[low-confidence]');
  });

  it('fail-opens (injects nothing) when kb search exits non-zero', async () => {
    const result = await runKbContextInjection(
      { prompt: 'q', sessionId: 's5' },
      { env: {}, stateDir: await tmpStateDir(), execKbSearch: execReturning('', 1) },
    );
    expect(result.stdout).toBe('');
  });

  it('fail-opens when kb search returns malformed output', async () => {
    const result = await runKbContextInjection(
      { prompt: 'q', sessionId: 's6' },
      { env: {}, stateDir: await tmpStateDir(), execKbSearch: execReturning('not json at all') },
    );
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('skipped');
  });

  it('queries KB on the task body, not the playbook context header (#1431)', async () => {
    const header =
      '> _Kookr playbook context — you are executing the **Deploy** playbook '
      + '(scope: project). Its definition file is at `/path/to/.kookr/playbooks/deploy.md`. '
      + 'If asked to modify this playbook, edit that file._';
    let capturedQuery = '';
    await runKbContextInjection(
      { prompt: `${header}\n\nhow does atomic save work`, sessionId: 's-hdr' },
      {
        env: {},
        stateDir: await tmpStateDir(),
        execKbSearch: async (args) => {
          capturedQuery = args[1] ?? '';
          return { stdout: searchPayload({ state: 'no-relevant-context' }, []), stderr: '', exitCode: 0 };
        },
      },
    );
    expect(capturedQuery).toBe('how does atomic save work');
    expect(capturedQuery).not.toContain('Kookr playbook context');
  });

  it('does nothing for an empty prompt', async () => {
    const result = await runKbContextInjection(
      { prompt: '   ', sessionId: 's7' },
      { env: {}, stateDir: await tmpStateDir(), execKbSearch: execReturning(searchPayload({}, [])) },
    );
    expect(result.stdout).toBe('');
  });
});

// --- runHook (UserPromptSubmit entry) ---------------------------------------

describe('runHook', () => {
  const enabledEnv = { KOOKR_KB_CONTEXT_INJECT: '1' };

  function event(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
      session_id: 's',
      cwd: '/repo',
      hook_event_name: 'UserPromptSubmit',
      prompt: 'how does X work',
      ...overrides,
    });
  }

  it('is inert when the opt-in env var is unset', async () => {
    let called = false;
    const result = await runHook(event(), {
      env: {},
      execKbSearch: async () => { called = true; return { stdout: '', stderr: '', exitCode: 0 }; },
    });
    expect(result).toEqual({ stdout: '', stderr: '', exitCode: 0 });
    expect(called).toBe(false);
  });

  it('runs the injection when enabled on a UserPromptSubmit event', async () => {
    const result = await runHook(event(), {
      env: enabledEnv,
      stateDir: await tmpStateDir(),
      execKbSearch: execReturning(searchPayload({ state: 'injected' }, [{ source: 'kb/a.md', content: 'relevant note' }])),
    });
    expect(result.stdout).toContain('relevant note');
    expect(result.exitCode).toBe(0);
  });

  it('ignores non-UserPromptSubmit events', async () => {
    const result = await runHook(event({ hook_event_name: 'Stop' }), {
      env: enabledEnv,
      execKbSearch: execReturning(searchPayload({}, [])),
    });
    expect(result.stdout).toBe('');
  });

  it('skips synthetic <task-notification> re-entries', async () => {
    const result = await runHook(event({ prompt: '<task-notification>done</task-notification>' }), {
      env: enabledEnv,
      execKbSearch: execReturning(searchPayload({}, [])),
    });
    expect(result.stdout).toBe('');
  });

  it('fail-opens on malformed stdin without throwing', async () => {
    const result = await runHook('{not json', { env: enabledEnv, execKbSearch: execReturning('') });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('');
  });
});
