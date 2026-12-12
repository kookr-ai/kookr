/**
 * `kookr wisdom-distill` — the deterministic half of the weekly wisdom
 * distillation (issue #4316, slice M3). The playbook
 * plugin/playbooks/wisdom-distill.md runs it in two steps around the one
 * model step (drafting):
 *
 *   kookr wisdom-distill collect [--dry-run] [--json]
 *   kookr wisdom-distill run     [--dry-run] [--json]
 *
 * The logic is in src/core/wisdom-distill/. This file wires the production
 * dependencies: the `wisdom` CLI through Kookr's own bin/wisdom shim (so the
 * core pin always applies, and nothing here can unpin it), the `kb` and `nb`
 * CLIs and the KB root for the sources, and an OpenRouter model of another
 * family than the drafter's for the blind check.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { OpenRouterLlmClient } from '../adapters/llm/openrouter-client.js';
import {
  BLIND_CHECK_SYSTEM_PROMPT,
  blindCheckUserMessage,
  parseVerdict,
  type BlindChecker,
  type CheckerResolver,
  type CheckOutcome,
  type ModelFamily,
} from '../core/wisdom-distill/gate.js';
import { collect, run, type DistillDeps, type StepResult, type WisdomRunner } from '../core/wisdom-distill/run.js';
import { parseNotebookUsageLog, type KbDoc, type NotebookShelf, type SourceReaders } from '../core/wisdom-distill/sources.js';

const USAGE = `kookr wisdom-distill — the weekly wisdom distillation (#4316, slice M3).

Usage:
  kookr wisdom-distill collect [--dry-run] [--json]
      Build this ISO week's source pool for the drafting model. Exits 0 with
      "already ran" when the week already has a report.
  kookr wisdom-distill run [--dry-run] [--json]
      Gate the drafts written next to the pool, apply at most 5 techniques with
      \`wisdom apply\`, and write the week's report.

  --dry-run   Apply nothing; the report is distill-<YYYY>-W<ww>.dry-run.json.
  --json      Print one JSON object instead of text.

Files: $KOOKR_WISDOM_REPORTS_DIR (default ~/.kookr/wisdom-reports).
A pause.json there makes a run apply nothing.

Exit codes: 0 done or already ran; 1 error; 2 usage; 3 another run holds the lock.`;

/**
 * Blind checkers, in order of preference; the first of a family other than the
 * drafter's is used. Only DeepSeek: on this host's OpenRouter account, a data
 * policy guardrail leaves no endpoint for the other families tried (Qwen,
 * Gemini, Mistral answer 404), so listing them would only look like a
 * fallback. A DeepSeek drafter therefore gets "gate unavailable".
 */
export const CHECKER_MODELS: ReadonlyArray<{ model: string; family: ModelFamily }> = [
  { model: 'deepseek/deepseek-v4.1-flash-1017', family: 'deepseek' },
];

export interface WisdomDistillIo {
  env?: NodeJS.ProcessEnv;
  out?: { log: (s: string) => void };
  err?: { error: (s: string) => void };
  /** Absolute path of Kookr's bin/wisdom.js; bin/kookr.js passes its sibling. */
  wisdomBin?: string;
  /** Absolute path of Kookr's bin/nb.js. */
  nbBin?: string;
  /** Tests replace the production dependencies. */
  deps?: DistillDeps;
}

function expandHome(p: string, env: NodeJS.ProcessEnv): string {
  const home = env.HOME ?? homedir();
  return p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p;
}

const filled = (v: string | undefined): v is string => typeof v === 'string' && v.trim() !== '';

export function reportsDirFrom(env: NodeJS.ProcessEnv): string {
  return filled(env.KOOKR_WISDOM_REPORTS_DIR)
    ? expandHome(env.KOOKR_WISDOM_REPORTS_DIR.trim(), env)
    : join(env.HOME ?? homedir(), '.kookr', 'wisdom-reports');
}

/** The store bin/wisdom serves: the same rule as bin/wisdom-lib.js `wisdomEnv`. */
function storeDirFrom(env: NodeJS.ProcessEnv): string {
  const raw = filled(env.KOOKR_WISDOM_DIR) ? env.KOOKR_WISDOM_DIR : filled(env.WISDOM_DIR) ? env.WISDOM_DIR : '~/.kookr/wisdom';
  return expandHome(raw.trim(), env);
}

/** `wisdom` through Kookr's bin/wisdom shim: the committed core pin always applies. */
export function shimWisdomRunner(wisdomBin: string, env: NodeJS.ProcessEnv): WisdomRunner {
  return {
    storeDir: storeDirFrom(env),
    run(argv, opts) {
      const childEnv = { ...env, ...(opts?.storeDir ? { KOOKR_WISDOM_DIR: opts.storeDir } : {}) };
      const r = spawnSync(process.execPath, [wisdomBin, ...argv], { env: childEnv, encoding: 'utf8', timeout: 60_000 });
      return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr || (r.error ? String(r.error) : '') };
    },
  };
}

function runJson(cmd: string, args: string[], env: NodeJS.ProcessEnv): unknown {
  const r = spawnSync(cmd, args, { env, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error(`${[cmd, ...args.slice(0, 2)].join(' ')}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${[cmd, ...args.slice(0, 2)].join(' ')} exited ${r.status}: ${(r.stderr ?? '').trim().split('\n')[0] ?? ''}`);
  return JSON.parse(r.stdout);
}

/** Read each source once per process, so the stale check compares against one snapshot. */
function memo<T>(fn: () => T): () => T {
  let done = false;
  let value: T;
  return () => {
    if (!done) {
      value = fn();
      done = true;
    }
    return value;
  };
}

export function productionSources(env: NodeJS.ProcessEnv, nbBin: string): SourceReaders {
  const kbRoot = filled(env.KNOWLEDGE_BASES_ROOT_DIR) ? expandHome(env.KNOWLEDGE_BASES_ROOT_DIR.trim(), env) : join(env.HOME ?? homedir(), 'knowledge_bases');
  const nb = (args: string[]) => runJson(process.execPath, [nbBin, ...args], env);
  return {
    lessons: memo(() => {
      const listing = runJson('kb', ['ls', 'agent-task-lessons', '--format=json', '--long'], env) as { documents?: Array<{ path: string; mtime: string }> };
      // A changed output shape must show up in the report's errors, not as an empty source.
      if (!Array.isArray(listing.documents)) throw new Error('kb ls agent-task-lessons: unexpected output (no "documents" list)');
      return listing.documents.map((d): KbDoc => ({ path: d.path, mtime: d.mtime, text: readFileSync(join(kbRoot, 'agent-task-lessons', d.path), 'utf8') }));
    }),
    notebooks: memo(() => {
      const { dir } = nb(['path', '--json']) as { dir: string };
      if (typeof dir !== 'string') throw new Error('nb path --json: unexpected output (no "dir")');
      const shelves = readdirSync(dir).filter((f) => f.endsWith('.md') && !f.startsWith('.')).map((f) => f.slice(0, -3)).filter((s) => !s.includes('@'));
      if (shelves.length === 0) return [];
      const shown = nb(['show', ...shelves, '--json']);
      const list = (Array.isArray(shown) ? shown : [shown]) as Array<{ shelf: string; entries: Array<{ id: string; score: number; text: string }> }>;
      if (!list.every((s) => s && typeof s.shelf === 'string' && Array.isArray(s.entries))) throw new Error('nb show --json: unexpected output (a shelf without "entries")');
      return list.map((s): NotebookShelf => ({ shelf: s.shelf, entries: s.entries.map((e) => ({ id: e.id, score: e.score, text: e.text })) }));
    }),
    notebookTasks: memo(() => {
      const { path } = nb(['path', '--usage', '--json']) as { path: string };
      if (typeof path !== 'string') throw new Error('nb path --usage --json: unexpected output (no "path")');
      // The rotated log is older, so it is read first: the first add of an entry wins.
      const text = [`${path}.1`, path].filter((p) => existsSync(p)).map((p) => readFileSync(p, 'utf8')).join('\n');
      return parseNotebookUsageLog(text);
    }),
    wisdomKb: memo(() => {
      const dir = join(kbRoot, '_wisdom');
      if (!existsSync(dir)) return [];
      return readdirSync(dir)
        .filter((f) => f.endsWith('.md'))
        .map((f): KbDoc => ({ path: f, mtime: statSync(join(dir, f)).mtime.toISOString(), text: readFileSync(join(dir, f), 'utf8') }));
    }),
  };
}

/** Provider failures that mean the checker cannot be used this run: fail closed. */
const UNAVAILABLE_CATEGORIES = new Set(['auth', 'unreachable', 'client_4xx']);

export interface CheckerClient {
  completeDetailed(req: { system: string; userMessage: string; maxTokens: number; timeoutMs: number }): Promise<{ text: string | null; finishReason: string | null; failureCategory?: string }>;
}

export function openRouterChecker(
  env: NodeJS.ProcessEnv,
  makeClient: (opts: { apiKey: string; model: string; timeoutMs: number }) => CheckerClient = (opts) => new OpenRouterLlmClient(opts),
): CheckerResolver {
  return (drafterFamily) => {
    const key = env.KOOKR_OPENROUTER_API_KEY?.trim() || env.OPENROUTER_API_KEY?.trim();
    if (!key) return { unavailable: 'no OpenRouter key in the environment (KOOKR_OPENROUTER_API_KEY or OPENROUTER_API_KEY)' };
    const pick = CHECKER_MODELS.find((c) => c.family !== drafterFamily);
    if (!pick) return { unavailable: `no checker model of a family other than ${drafterFamily}` };
    // An explicit model, never KOOKR_LLM_MODEL: that could name the drafter's own family.
    const client = makeClient({ apiKey: key, model: pick.model, timeoutMs: 60_000 });
    const checker: BlindChecker = {
      model: pick.model,
      family: pick.family,
      async check(payload): Promise<CheckOutcome> {
        let detail: Awaited<ReturnType<CheckerClient['completeDetailed']>>;
        try {
          detail = await client.completeDetailed({ system: BLIND_CHECK_SYSTEM_PROMPT, userMessage: blindCheckUserMessage(payload), maxTokens: 400, timeoutMs: 60_000 });
        } catch (err) {
          // The client throws on a failed request, with the category on the error.
          const cat = (err as { providerFailureCategory?: string } | null)?.providerFailureCategory;
          if (cat && UNAVAILABLE_CATEGORIES.has(cat)) return { error: 'unavailable', detail: cat };
          return { error: 'transient', detail: cat ?? 'request failed' };
        }
        if (detail.text === null) {
          const cat = detail.failureCategory;
          if (cat && UNAVAILABLE_CATEGORIES.has(cat)) return { error: 'unavailable', detail: cat };
          return { error: 'transient', detail: cat ?? detail.finishReason ?? 'no reply' };
        }
        return parseVerdict(detail.text);
      },
    };
    return checker;
  };
}

function productionDeps(io: WisdomDistillIo, env: NodeJS.ProcessEnv): DistillDeps {
  // bin/kookr.js passes its own siblings, so the pin is the one of the checkout
  // that `kookr` runs from. There is no other way to name them.
  if (!io.wisdomBin || !io.nbBin) throw new Error('internal: the wisdom and nb shims were not passed (run this through `kookr wisdom-distill`)');
  return {
    reportsDir: reportsDirFrom(env),
    wisdom: shimWisdomRunner(io.wisdomBin, env),
    sources: productionSources(env, io.nbBin),
    checker: openRouterChecker(env),
    ...(filled(env.KOOKR_TASK_ID) ? { taskId: env.KOOKR_TASK_ID.trim() } : {}),
  };
}

export async function runWisdomDistillCli(argv: string[], io: WisdomDistillIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const out = io.out ?? console;
  const err = io.err ?? console;
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help' || rest.includes('--help') || rest.includes('-h')) {
    out.log(USAGE);
    return sub ? 0 : 2;
  }
  const unknown = rest.filter((a) => a !== '--dry-run' && a !== '--json');
  if ((sub !== 'collect' && sub !== 'run') || unknown.length > 0) {
    err.error(`kookr wisdom-distill: ${sub !== 'collect' && sub !== 'run' ? `unknown subcommand "${sub}"` : `unknown option ${unknown[0]}`}`);
    err.error(USAGE);
    return 2;
  }
  const dryRun = rest.includes('--dry-run');
  const json = rest.includes('--json');
  let result: StepResult;
  try {
    const deps = io.deps ?? productionDeps(io, env);
    result = sub === 'collect' ? collect(deps, { dryRun }) : await run(deps, { dryRun });
  } catch (e) {
    err.error(`kookr wisdom-distill ${sub}: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  if (json) out.log(JSON.stringify(result.json));
  else for (const line of result.lines) out.log(line);
  return result.code;
}
