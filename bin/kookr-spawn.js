#!/usr/bin/env node
// kookr spawn — create a Kookr task for the current working directory.
//
// Usage:
//   kookr spawn "prompt text"
//   kookr spawn --prompt-file /tmp/prompt.md
//   cat prompt.md | kookr spawn
//
// Contract with the server: POST {base}/api/tasks with JSON body and
// X-Kookr-Launch-Source: cli header. Server at /api/health must return
// JSON containing a `serverStartedAt` field — that is the shape-check
// that distinguishes a Kookr instance from an unrelated service.

import { pathToFileURL } from 'node:url';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve as pathResolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  classifyRestartIntent,
  firstRestartIntentAcrossPorts,
  formatAge,
  readRestartIntent,
  resolveKookrDir,
  restartIntentJson,
} from './kookr-restart-intent.js';

const PORTS_TO_TRY = [4800, 4801];
const PROBE_TIMEOUT_MS = 1500;
const RETRY_DELAY_MS = 3000;
const DEFAULT_RETRIES = 3;
const MAX_RETRIES = 10;
// Issue #1975: when /api/deploy/status says a redeploy is in progress (or a
// recent restart blackout is still settling), keep probing past the default
// connect-retry budget so orchestrators do not treat intentional restarts as
// outages. 45s sits in the issue's 30–60s range.
const DEFAULT_REDEPLOY_WAIT_MS = 45_000;
const RECENT_RESTART_WINDOW_MS = 60_000;
const MAX_REDEPLOY_WAIT_MS = 300_000;
// /api/deploy/status runs git fetch + rev-parse work before returning; a
// live prod probe commonly takes 2–5s, so reusing PROBE_TIMEOUT_MS (1.5s)
// would always treat a live deploying server as unreachable (#1975 review).
const DEPLOY_STATUS_TIMEOUT_MS = 15_000;
const POST_TIMEOUT_MS = 10_000;
// Issue #3928: when no server answers but the deploy script's planned-restart
// note (~/.kookr/restart-intent.json, bin/kookr-restart-intent.js) says a
// restart is in progress, keep probing until the server is back, the note goes
// stale (a failed deploy), or the caller's limit passes — instead of giving up
// after the short connect retry. A server that is down cannot answer
// /api/deploy/status, so the note on local disk is the only signal left.
const RESTART_PROGRESS_LOG_INTERVAL_MS = 30_000;
const MAX_RESTART_WAIT_SECONDS = 3600;
const LOST_LAUNCH_TITLE_MAX_CHARS = 160;
const OPERATOR_SIGNAL_SCHEMA = 'operator-signal.v1';
// #1591: ambiguous-outcome reconciliation. A POST that times out (client abort
// at POST_TIMEOUT_MS) or returns a 5xx leaves the task's existence unknown — it
// may or may not have been created. When an idempotency key is in play a re-POST
// with the SAME key is safe: the server ledger replays the earlier launch
// outcome, including an active prompt duplicate, or launches fresh when no
// lasting outcome exists (see docs/reference/spawn-contract.md). So the client
// reconciles by re-POSTing with backoff instead of exiting ambiguous. 429
// backpressure is a definitive, task-not-created rejection and is surfaced to
// the operator rather than silently retried.
const RECONCILE_MAX_RETRIES = 2;
const RECONCILE_BASE_DELAY_MS = 500;
const RECONCILE_MAX_DELAY_MS = 8_000;
const WAIT_READ_TIMEOUT_MS = 2_000;
const WAIT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_MAX_PROMPT_BYTES = 1024 * 1024;
const CLI_VERSION = '1.0.0';

const EXIT_OK = 0;
const EXIT_USER_ERROR = 2;
const EXIT_NO_SERVER = 3;
const EXIT_SERVER_ERROR = 4;
const EXIT_DUPLICATE_BLOCKED = 5;
const EXIT_WAIT_TIMEOUT = 6;
const DEDUPE_MODES = new Set(['warn', 'block', 'skip']);
const TERMINAL_TASK_STATUSES = new Set(['completed', 'cancelled', 'terminated']);
// #681: union of every agent's accepted reasoning-effort levels — claude-code
// (low|medium|high|xhigh|max) ∪ codex-cli (none|minimal|low|medium|high|xhigh|max|ultra).
// This is a cross-agent fast-fail check only: the CLI cannot know which agent a
// `round-robin` launch resolves to, so the authoritative agent-specific check
// runs server-side for agent-specific validation. Keep in sync with
// ALL_EFFORT_LEVELS in
// src/shared/contracts/agent-types.ts.
// Keep in sync with AVAILABLE_AGENT_TYPES in src/shared/contracts/agent-types.ts
// (parity-tested in src/cli/kookr-spawn-agents.test.ts).
const ACCEPTED_AGENTS = new Set(['claude-code', 'codex-cli', 'grok-build', 'agy-cli', 'opencode']);
const EFFORT_LEVELS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const GPT_6_ASTRA_EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
// #1518: known model base ids for CLI fast-fail. Keep in sync with
// ALL_MODEL_IDS and the per-agent model-id lists in
// src/shared/contracts/agent-types.ts (CLAUDE_MODEL_IDS is parity-tested against
// CLAUDE_CODE_MODEL_IDS in src/cli/claude-model-allowlist-parity.test.ts).
// Dated suffixes (e.g. claude-haiku-4-5-20251001) are accepted when they start
// with a known base. Authoritative agent-specific check still runs server-side.
const CLAUDE_MODEL_IDS = [
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-fable-5',
  'claude-opus-5-6',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-opus-4-6',
  'claude-sonnet-5-6',
  'claude-sonnet-5-5',
  'claude-sonnet-5',
  'claude-sonnet-4-6',
  'claude-haiku-5-5',
  'claude-haiku-4-5',
];
const AGY_MODEL_IDS = [
  'gemini-helium-xhigh',
  'gemini-helium-high',
  'gemini-helium-medium',
  'gemini-helium-low',
  'gemini-4-neon-xhigh',
  'gemini-4-neon-high',
  'gemini-4-neon-medium',
  'gemini-4-neon-low',
  'gemini-4-carbon-high',
  'gemini-4-carbon-medium',
  'gemini-4-carbon-low',
  'gemini-4-hydrogen-xhigh',
  'gemini-4-hydrogen-high',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-low',
  'gemini-pro-orchestrator-neon',
  'gemini-pro-orchestrator',
  'gemini-pro-orchestrator-argon',
  'claude-opus-5-5-high',
  'claude-opus-5-5-medium',
  'claude-opus-5-5-low',
  'claude-sonnet-5-5-high',
  'claude-sonnet-5-5-medium',
  'claude-sonnet-5-5-low',
];
const MODEL_IDS = [
  ...CLAUDE_MODEL_IDS,
  'gpt-6-astra',
  ...AGY_MODEL_IDS,
];
// opencode takes free-form `provider/model` ids, validated by shape. Keep in
// sync with OPENCODE_MODEL_ID_PATTERN / isValidOpenCodeModelId in
// src/shared/contracts/agent-types.ts (parity-tested in src/cli/kookr-spawn.test.ts).
const OPENCODE_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._:-]*)+$/;
function isValidOpenCodeModelId(model) {
  return typeof model === 'string'
    && model.length <= 200
    && !model.includes('..')
    && OPENCODE_MODEL_ID_PATTERN.test(model);
}
// opencode worker profile ids (plugin/opencode-profiles/<id>.md). Keep in sync with
// OPENCODE_PROFILE_ID_PATTERN in src/adapters/opencode-profiles.ts (parity-tested).
const OPENCODE_PROFILE_ID_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
const MODEL_TIERS = new Set(['small']);
function isKnownModelId(model) {
  if (typeof model !== 'string' || model.length === 0) return false;
  if (MODEL_IDS.includes(model)) return true;
  return CLAUDE_MODEL_IDS.some((id) => model.startsWith(`${id}-`));
}
// #1526 Phase B: keep in sync with MAX_IDEMPOTENCY_KEY_LENGTH in
// src/shared/contracts/launch.ts.
const MAX_IDEMPOTENCY_KEY_LENGTH = 200;

/** Truthy env parse for boolean opt-in flags (`1`/`true`/`yes`/`on`, case-insensitive). */
function isTruthyEnv(value) {
  return /^(1|true|yes|on)$/i.test(String(value ?? '').trim());
}

/**
 * Derive a stable idempotency key from the spawn's identity when the caller
 * opts in (`--auto-idempotency` / `KOOKR_SPAWN_AUTO_IDEMPOTENCY`) but supplies no
 * explicit `--idempotency-key`.
 *
 * Why: the client POST aborts at POST_TIMEOUT_MS (10s) but the server may take up
 * to DEFAULT_LAUNCH_TIMEOUT_MS (180s) to finish launching. A client timeout can
 * therefore land the task server-side and strand a duplicate on the operator's
 * retry. A key keyed on the spawn's identity turns that retry into an idempotent
 * replay (the server ledger has a 24h TTL — see core/idempotency-ledger.ts).
 *
 * The server ledger's rolling 24h TTL (core/idempotency-ledger.ts) bounds replay
 * on its own, so this key carries NO time component: a fixed calendar bucket
 * would double-launch a retry that crosses the bucket boundary while the ledger
 * entry is still live (a real midnight bug); the rolling TTL is the correct and
 * only sound window.
 *
 * SCOPE — read before relying on this: the key hashes the prompt, cwd, criteria,
 * agent, model policy, playbook path, playbook scope, and playbook parameter
 * values (--param). It does not hash playbook file contents. It only replays retries that re-issue the *identical* spawn. A
 * caller whose retry regenerates the prompt
 * (an embedded random branch suffix, a timestamp, etc.) computes a *different*
 * key and will NOT replay — for those, pass an explicit `--idempotency-key`
 * that encodes the logical intent (e.g. the issue number), which survives
 * prompt entropy. The prompt cannot be dropped from the identity either:
 * without it, two different spawns in the same cwd would collide. This is an
 * opt-in convenience for stable-prompt spawns, not a general orphan cure for
 * entropy-prompt orchestrators.
 *
 * @param {{ prompt: string|null, cwd: string, criteria?: string|null, agent?: string|null, effort?: string|null, model?: string|null, modelTier?: string|null, profile?: string|null, playbook?: string|null, playbookScope?: string|null, playbookParams?: Record<string, string>|null }} input
 * @returns {string} an `auto-<16-hex>` key, always ≤ MAX_IDEMPOTENCY_KEY_LENGTH.
 */
function deriveAutoIdempotencyKey({ prompt, cwd, criteria = null, agent = null, effort = null, model = null, modelTier = null, profile = null, chrome = false, playbook = null, playbookScope = null, playbookParams = null }) {
  // JSON.stringify gives unambiguous, printable field separation (no control
  // chars in the source) so distinct field splits can't collide.
  const hasModelPolicy = effort !== null || model !== null || modelTier !== null;
  const identity = JSON.stringify([
    prompt ?? '',
    cwd ?? '',
    criteria ?? '',
    agent ?? '',
    // Preserve the pre-model-tier identity when no policy is supplied. A
    // timeout retry that crosses a deploy must still find its ledger entry.
    ...(hasModelPolicy ? ['model-policy', effort ?? '', model ?? '', modelTier ?? ''] : []),
    ...(profile ? ['profile', profile] : []),
    // Appended only when set so keys of non-chrome spawns stay unchanged.
    ...(chrome ? ['chrome'] : []),
    ...(playbook ? [playbook, playbookScope ?? 'project'] : []),
    // #3644: two spawns that differ only in --param are different launches.
    // Appended only when present so keys without --param stay unchanged.
    // Sorted so --param order does not change the key.
    ...(playbookParams && Object.keys(playbookParams).length > 0
      ? ['params', Object.entries(playbookParams).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]
      : []),
  ]);
  // 64-bit digest — collision-negligible at any realistic spawn rate.
  const digest = createHash('sha256').update(identity, 'utf8').digest('hex').slice(0, 16);
  return `auto-${digest}`;
}

/**
 * A confirmed duplicate is a new logical launch, so it cannot reuse the key
 * that the server associated with the active task. Bind a short replacement
 * key to both identities so repeating the same confirmation reconciles to the
 * intentional duplicate instead of creating another one.
 */
function deriveConfirmedDuplicateIdempotencyKey(idempotencyKey, duplicateTaskId) {
  if (!idempotencyKey) return null;
  const digest = createHash('sha256')
    .update(JSON.stringify([idempotencyKey, duplicateTaskId ?? '']), 'utf8')
    .digest('hex')
    .slice(0, 16);
  return `duplicate-${digest}`;
}

// ---------- arg parsing ----------

const HELP_TEXT = `kookr spawn — create a Kookr task from the current working directory.

Usage:
  kookr spawn [OPTIONS] [PROMPT...]
  kookr spawn --prompt-file <path> [OPTIONS]
  cat prompt.md | kookr spawn [OPTIONS]
  kookr-spawn [OPTIONS] [PROMPT...]        Deprecated compatibility alias.

Options:
  -C, --cwd <path>         Working directory for the task (default: cwd).
  -a, --agent <type>       claude-code, codex-cli, grok-build, agy-cli, or
                           opencode (default: server default).
      --effort <level>     Reasoning effort for this task (default: server's
                           per-agent-type setting, else the agent CLI default).
                           claude-code: low|medium|high|xhigh|max.
                           codex-cli:   none|minimal|low|medium|high|xhigh|max|ultra.
                           gpt-6-astra: low|medium|high|xhigh|max|ultra.
                           agy-cli:     low|medium|high|xhigh|max.
                           grok-build:  omit --effort (server rejects any value).
      --model <id>         Pin the model for this task (default: agent CLI /
                           env default; agy-cli defaults to gemini-helium-xhigh).
                           claude-code accepts known Claude ids
                           (e.g. claude-opus-5, claude-fable-5,
                           claude-opus-4-8, claude-sonnet-5,
                           claude-haiku-4-5 and dated
                           suffixes). codex-cli accepts gpt-6-astra.
                           agy-cli accepts Antigravity model ids (e.g.
                           gemini-helium-xhigh, gemini-helium-low,
                           gemini-4-neon-high). grok-build rejects --model
                           (use --model-tier for portable model intent).
                           opencode (scoped worker, never auto-selected) takes
                           a provider/model id, e.g.
                           deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1214.
      --profile <id>       opencode worker profile (scoped-fix, reviewer,
                           test-auditor); requires --agent opencode. The
                           server validates the id.
      --account <name>     Claude account to run on: "host" or a name from
                           \`kookr account list\`. Implies --agent claude-code.
                           Default: the account set with
                           \`kookr account default\`.
      --chrome             Turn on Claude in Chrome for the task (claude
                           --chrome), as a playbook's \`chrome: true\` does.
                           Implies --agent claude-code.
      --model-tier <tier>  Portable model intent resolved after agent choice.
                           small = Haiku, Luna/high, Grok 4.6, or Gemini Helium
                           low (agy-cli).
                           Codex requires the Kookr fork; stock/older binaries
                           fail closed (run pnpm codex:rebuild from Kookr).
      --criteria <text>    Acceptance criteria. Note: this is argv-exposed.
      --dedupe <mode>      warn, block, or skip (default: warn).
      --idempotency-key <key>
                           Opaque retry key (issue #1526). Re-running with the
                           SAME key replays the earlier launch outcome instead
                           of launching a second task. If that outcome was an
                           active-prompt duplicate, Kookr repeats the duplicate
                           warning and confirmation flow.
                           Distinct from --dedupe, which compares prompt+cwd;
                           an idempotency key survives prompt text that varies
                           between attempts (e.g. an embedded random suffix).
      --auto-idempotency   When no --idempotency-key is given, derive one
                           (auto-<hash>) from prompt, cwd, criteria, agent,
                           model policy, and any playbook path/scope/--param
                           values. A
                           client-timeout retry replays only when those inputs
                           are unchanged (bounded by the
                           server's 24h idempotency TTL). If any input can change
                           between retries, pass an explicit --idempotency-key
                           instead. Also enabled by
                           KOOKR_SPAWN_AUTO_IDEMPOTENCY=1. No effect under
                           --dedupe=skip (intentional duplicate).
      --no-auto-idempotency  Force it off, overriding the env default.
      --queue              Do not launch now: add the launch to the server's
                           ready queue. Kookr starts it by itself, oldest
                           first, once a slot for ordinary launches is free
                           and the host is not overloaded. See
                           \`kookr queue list\`. Cannot be combined with --wait.
      --wait[=<seconds>]   After creating the task, poll until it raises
                           completion-ready or reaches a terminal state.
      --restart-wait <seconds>
                           Upper limit on waiting through a planned Kookr
                           restart (0..${MAX_RESTART_WAIT_SECONDS}; 0 = only the short retry).
                           When no server answers and the deploy's
                           restart note (~/.kookr/restart-intent.json) says
                           a restart is in progress, spawn keeps probing
                           until the server is back, then launches as usual.
                           Default: until the note goes stale (the deploy's
                           own deadline). Also KOOKR_SPAWN_RESTART_WAIT_SECONDS.
      --parent-task-id <uuid>  Override the parent task linkage explicitly.
      --no-parent-task     Launch detached, ignoring KOOKR_TASK_ID.
      --auto-close-on-signal
                           Auto-complete one hour after
                           "kookr signal completion-ready" (frees a slot).
      --no-auto-close-on-signal
                           Opt this task out, overriding any inherited policy.
      --unattended         Mark the task autonomous: deny interactive tools
                           (AskUserQuestion and equivalents) so a blocking call
                           fails fast and flags the task operator-needed instead
                           of hanging with nobody to answer.
      --playbook <path>    Launch a playbook. The server reads delivery policy
                           from the metadata block at the top of that
                           playbook. A prompt, when given, is supplied as the
                           playbook's required \`prompt\` parameter; a playbook
                           without one (e.g. implement-github-issue.md) is
                           launched with no prompt and its --param values.
                           With no prompt argument or file, it still reads a
                           piped stdin, but gives up after 5s with no data;
                           pass </dev/null to skip that wait, and always
                           inside a \`while read\` loop.
                           Requires --idempotency-key or --auto-idempotency.
      --playbook-scope <scope>
                           Select the playbook collection to search: project,
                           user, or installed plugin (default: project).
                           Requires --playbook.
      --param <key=value>  Set a playbook parameter; repeat for several
                           (e.g. --param issueSelector=123). Splits on the
                           first '='. The server rejects keys the playbook
                           does not declare and names any missing required
                           parameter. Requires --playbook.
  -f, --prompt-file <path> Read prompt from a file (hook-safe).
      --claim-issue <n>    Atomically claim GitHub issue <n> as part of task
                           creation (RFC issue-ownership-lock PR 1b). Repeat
                           to atomically claim a bundle of issues for one task
                           (RFC Follow-up B). When any issue is already owned
                           by another live task the spawn fails with exit 6
                           and no task is created. No-op when the server has
                           KOOKR_ISSUE_CLAIMS off.
      --claim-repo <r>     Home repo for --claim-issue (owner/repo). Optional;
                           the server resolves from cwd when omitted. Pass
                           explicitly from forks / playbooks.
      --dry-run            Validate + resolve + dedupe, print the would-be
                           POST body, and exit without creating a task.
                           Exit codes match a real spawn for discovery and
                           dedupe (including exit 5 on blocked duplicates).
      --json               Print one machine-readable JSON envelope to stdout.
  -h, --help               Show this help.

Parent-task linking:
  When launched from inside a Kookr-managed task, kookr-spawn auto-forwards
  KOOKR_TASK_ID as parentTaskId so the new task shows up as a child in the
  dashboard. Pass --parent-task-id to override or --no-parent-task to opt out.
  Outside a managed task (no KOOKR_TASK_ID) the field is omitted entirely.

Auto-close on completion signal:
  When --auto-close-on-signal is set (or inherited from the parent task), the
  spawned task auto-completes after its "kookr signal completion-ready" signal
  has been pending for one hour, instead of waiting indefinitely for manual
  review. If the flag is omitted, the new task inherits the parent's policy —
  so it propagates automatically down a self-continuation chain. Pass
  --no-auto-close-on-signal to opt a successor out of an inherited policy.

Environment:
  KOOKR_API_BASE_URL              Base URL of a running Kookr server
                                   (overrides auto-detect).
  KOOKR_PORT                      Specific port on 127.0.0.1 (overrides auto-detect).
  KOOKR_TASK_ID                   Current Kookr task id; auto-forwarded as
                                   parentTaskId unless --no-parent-task is set
                                   or --parent-task-id overrides it.
  KOOKR_SPAWN_MAX_PROMPT_BYTES    Max bytes for piped stdin (default: 1048576).
  KOOKR_SPAWN_CONNECT_RETRIES     Connectivity sweep retries (default: 3, max: 10).
  KOOKR_SPAWN_REDEPLOY_WAIT_MS    When health probes fail and deploy/status is
                                   unreachable (mid-blackout), optionally extend
                                   the connect wait by this many ms (0..300000).
                                   When status reports deploying, spawn already
                                   waits up to ${DEFAULT_REDEPLOY_WAIT_MS}ms.
  KOOKR_SPAWN_RESTART_WAIT_SECONDS
                                  Upper limit on the planned-restart wait
                                   (same as --restart-wait; the flag wins).
  KOOKR_OPERATOR_SIGNAL_DIR       Where a lost-launch operator alert is written
                                   (default ~/.kookr/playbook-state/operator-signals).

Hook-safety inside a Claude Code session:
  When invoked through a Claude Code Bash tool, positional argv and
  --criteria values appear on the bash command line and may be blocked
  by PreToolUse hooks that scan for strings like "gh pr create" or
  "git push --force". If your prompt might contain such text, pass it
  via --prompt-file (or piped stdin) instead — the flag's *value* is
  still a file path, and the hook does not see the file contents.

Exit codes:
  0  Task created (or idempotent dedup against an already-active task).
     Also: --dry-run preview succeeded (no blocked duplicate).
  2  User error (bad flags, empty prompt, missing cwd, etc.).
  3  No Kookr server reachable (including a planned restart that went
     stale or outlasted --restart-wait; an operator alert is written).
  4  Server returned an error.
  5  Duplicate active prompt blocked.
  6  --claim-issue held by another live task, OR --wait timed out.`;

function parseArgs(argv) {
  const out = {
    prompt: null,
    positional: [],
    cwd: null,
    agent: null,
    effort: null,
    model: null,
    modelTier: null,
    profile: null,
    claudeAccount: null,
    chrome: false,
    criteria: null,
    dedupe: 'warn',
    idempotencyKey: null,
    autoIdempotency: null,
    promptFile: null,
    parentTaskId: null,
    noParentTask: false,
    autoCloseOnSignal: null,
    unattended: false,
    playbook: null,
    playbookScope: null,
    // #3644: ordered `--param key=value` pairs, folded into an object below.
    playbookParams: [],
    claimIssue: null,
    claimIssues: [],
    claimRepo: null,
    dryRun: false,
    json: false,
    queue: false,
    wait: false,
    waitTimeoutSeconds: null,
    restartWaitSeconds: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    const eat = () => {
      const v = argv[++i];
      if (v === undefined) {
        throw new UsageError(`option ${tok} requires a value`);
      }
      return v;
    };
    if (tok === '-h' || tok === '--help') {
      out.help = true;
    } else if (tok === '--json') {
      out.json = true;
    } else if (tok === '--dry-run') {
      out.dryRun = true;
    } else if (tok === '--queue') {
      out.queue = true;
    } else if (tok === '-C' || tok === '--cwd') {
      out.cwd = eat();
    } else if (tok === '-a' || tok === '--agent') {
      out.agent = eat();
    } else if (tok === '--effort') {
      out.effort = eat();
    } else if (tok.startsWith('--effort=')) {
      out.effort = tok.slice('--effort='.length);
    } else if (tok === '--model') {
      out.model = eat();
    } else if (tok.startsWith('--model=')) {
      out.model = tok.slice('--model='.length);
    } else if (tok === '--model-tier') {
      out.modelTier = eat();
    } else if (tok.startsWith('--model-tier=')) {
      out.modelTier = tok.slice('--model-tier='.length);
    } else if (tok === '--profile') {
      out.profile = eat();
    } else if (tok.startsWith('--profile=')) {
      out.profile = tok.slice('--profile='.length);
    } else if (tok === '--chrome') {
      out.chrome = true;
    } else if (tok === '--account') {
      out.claudeAccount = eat();
    } else if (tok.startsWith('--account=')) {
      out.claudeAccount = tok.slice('--account='.length);
    } else if (tok === '--criteria') {
      out.criteria = eat();
    } else if (tok === '--dedupe') {
      out.dedupe = eat();
    } else if (tok.startsWith('--dedupe=')) {
      out.dedupe = tok.slice('--dedupe='.length);
    } else if (tok === '--idempotency-key') {
      out.idempotencyKey = eat();
    } else if (tok.startsWith('--idempotency-key=')) {
      out.idempotencyKey = tok.slice('--idempotency-key='.length);
    } else if (tok === '--auto-idempotency') {
      out.autoIdempotency = true;
    } else if (tok === '--no-auto-idempotency') {
      out.autoIdempotency = false;
    } else if (tok === '--wait') {
      out.wait = true;
    } else if (tok.startsWith('--wait=')) {
      out.wait = true;
      out.waitTimeoutSeconds = parseWaitTimeoutSeconds(tok.slice('--wait='.length));
    } else if (tok === '--restart-wait') {
      out.restartWaitSeconds = parseRestartWaitSeconds(eat(), '--restart-wait');
    } else if (tok.startsWith('--restart-wait=')) {
      out.restartWaitSeconds = parseRestartWaitSeconds(tok.slice('--restart-wait='.length), '--restart-wait');
    } else if (tok === '--parent-task-id') {
      out.parentTaskId = eat();
    } else if (tok.startsWith('--parent-task-id=')) {
      out.parentTaskId = tok.slice('--parent-task-id='.length);
    } else if (tok === '--no-parent-task') {
      out.noParentTask = true;
    } else if (tok === '--auto-close-on-signal') {
      if (out.autoCloseOnSignal === false) {
        throw new UsageError('--auto-close-on-signal and --no-auto-close-on-signal are mutually exclusive');
      }
      out.autoCloseOnSignal = true;
    } else if (tok === '--no-auto-close-on-signal') {
      if (out.autoCloseOnSignal === true) {
        throw new UsageError('--auto-close-on-signal and --no-auto-close-on-signal are mutually exclusive');
      }
      out.autoCloseOnSignal = false;
    } else if (tok === '--unattended') {
      out.unattended = true;
    } else if (tok === '--playbook') {
      out.playbook = eat();
    } else if (tok.startsWith('--playbook=')) {
      out.playbook = tok.slice('--playbook='.length);
    } else if (tok === '--playbook-scope') {
      out.playbookScope = eat();
    } else if (tok.startsWith('--playbook-scope=')) {
      out.playbookScope = tok.slice('--playbook-scope='.length);
    } else if (tok === '--param') {
      out.playbookParams.push(eat());
    } else if (tok.startsWith('--param=')) {
      out.playbookParams.push(tok.slice('--param='.length));
    } else if (tok === '-f' || tok === '--prompt-file') {
      out.promptFile = eat();
    } else if (tok === '--claim-issue') {
      out.claimIssues.push(eat());
    } else if (tok.startsWith('--claim-issue=')) {
      out.claimIssues.push(tok.slice('--claim-issue='.length));
    } else if (tok === '--claim-repo') {
      out.claimRepo = eat();
    } else if (tok.startsWith('--claim-repo=')) {
      out.claimRepo = tok.slice('--claim-repo='.length);
    } else if (tok === '--') {
      // Everything after -- is positional
      for (let j = i + 1; j < argv.length; j++) out.positional.push(argv[j]);
      break;
    } else if (tok.startsWith('-')) {
      throw new UsageError(`unknown option: ${tok}`);
    } else {
      out.positional.push(tok);
    }
  }
  // Accept short aliases like `--agent agy` or `--agent antigravity`.
  if (out.agent === 'agy' || out.agent === 'antigravity' || out.agent === 'antigravity-cli') {
    out.agent = 'agy-cli';
  }
  // A Claude account only means something for Claude Code, so --account
  // without --agent picks it instead of letting round-robin land elsewhere.
  if (out.claudeAccount !== null && out.agent === null) out.agent = 'claude-code';
  // Same for --chrome: Claude in Chrome exists only in Claude Code.
  if (out.chrome && out.agent === null) out.agent = 'claude-code';
  if (out.agent !== null && !ACCEPTED_AGENTS.has(out.agent)) {
    throw new UsageError(
      `--agent must be "claude-code", "codex-cli", "grok-build", "agy-cli", or "opencode" (got: ${out.agent})`,
    );
  }
  if (!DEDUPE_MODES.has(out.dedupe)) {
    throw new UsageError(`--dedupe must be "warn", "block", or "skip" (got: ${out.dedupe})`);
  }
  if (out.effort !== null && !EFFORT_LEVELS.has(out.effort)) {
    throw new UsageError(
      `--effort must be one of: ${[...EFFORT_LEVELS].join(', ')} (got: ${out.effort})`,
    );
  }
  if (out.agent === 'opencode' && out.model !== null) {
    if (!isValidOpenCodeModelId(out.model)) {
      throw new UsageError(
        `--model for opencode must be a provider/model id (e.g. deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1214; got: ${out.model})`,
      );
    }
  } else if (out.model !== null && !isKnownModelId(out.model)) {
    throw new UsageError(
      `--model must be a known model id (e.g. ${MODEL_IDS.slice(0, 4).join(', ')}; got: ${out.model})`,
    );
  }
  if (
    out.model === 'gpt-6-astra'
    && out.effort !== null
    && !GPT_6_ASTRA_EFFORT_LEVELS.has(out.effort)
  ) {
    throw new UsageError(
      `--effort for gpt-6-astra must be one of: ${[...GPT_6_ASTRA_EFFORT_LEVELS].join(', ')} ` +
      `(got: ${out.effort})`,
    );
  }
  if (out.profile !== null) {
    // Charset mirror of OPENCODE_PROFILE_ID_PATTERN (src/adapters/opencode-profiles.ts); the
    // server validates that the profile actually exists.
    if (!OPENCODE_PROFILE_ID_PATTERN.test(out.profile)) {
      throw new UsageError(`--profile must match ${OPENCODE_PROFILE_ID_PATTERN} (got: ${out.profile})`);
    }
    if (out.agent !== 'opencode') {
      throw new UsageError('--profile is only valid with --agent opencode');
    }
  }
  if (out.claudeAccount !== null) {
    // Charset mirror of the account-name rule in src/core/claude-accounts.ts;
    // the server checks the account is registered.
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(out.claudeAccount)) {
      throw new UsageError(`--account must be a Claude account name like "work" (got: ${out.claudeAccount})`);
    }
    if (out.agent !== null && out.agent !== 'claude-code') {
      throw new UsageError('--account is only valid with --agent claude-code');
    }
  }
  if (out.chrome && out.agent !== 'claude-code') {
    throw new UsageError('--chrome is only valid with --agent claude-code');
  }
  if (out.modelTier !== null && !MODEL_TIERS.has(out.modelTier)) {
    throw new UsageError(`--model-tier must be "small" (got: ${out.modelTier})`);
  }
  if (out.modelTier !== null && (out.model !== null || out.effort !== null)) {
    throw new UsageError('--model-tier cannot be combined with --model or --effort');
  }
  if (out.queue && out.wait) {
    throw new UsageError('--queue cannot be combined with --wait: a queued launch starts later');
  }
  if (out.idempotencyKey !== null) {
    const trimmed = out.idempotencyKey.trim();
    if (trimmed === '') {
      throw new UsageError('--idempotency-key requires a non-empty value');
    }
    if (trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
      throw new UsageError(`--idempotency-key must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`);
    }
    out.idempotencyKey = trimmed;
  }
  if (out.parentTaskId !== null) {
    const trimmed = out.parentTaskId.trim();
    if (trimmed === '') {
      throw new UsageError('--parent-task-id requires a non-empty value');
    }
    out.parentTaskId = trimmed;
  }
  if (out.claimIssues.length > 0) {
    const parsedIssues = [];
    const seenIssues = new Set();
    for (const raw of out.claimIssues) {
      const n = Number(raw);
      if (!Number.isInteger(n) || n <= 0) {
        throw new UsageError(`--claim-issue must be a positive integer (got: ${raw})`);
      }
      if (seenIssues.has(n)) continue;
      seenIssues.add(n);
      parsedIssues.push(n);
    }
    out.claimIssues = parsedIssues;
    out.claimIssue = parsedIssues[0];
  }
  if (out.claimRepo !== null) {
    const trimmed = String(out.claimRepo).trim();
    if (trimmed === '') {
      throw new UsageError('--claim-repo requires a non-empty value');
    }
    if (out.claimIssues.length === 0) {
      throw new UsageError('--claim-repo requires --claim-issue');
    }
    out.claimRepo = trimmed;
  }
  if (out.parentTaskId !== null && out.noParentTask) {
    throw new UsageError('--parent-task-id and --no-parent-task are mutually exclusive');
  }
  if (out.playbook !== null) {
    const trimmed = out.playbook.trim();
    if (trimmed === '') throw new UsageError('--playbook requires a non-empty value');
    out.playbook = trimmed;
  }
  if (out.playbookScope !== null) {
    if (out.playbook === null) throw new UsageError('--playbook-scope requires --playbook');
    if (!['project', 'user', 'plugin'].includes(out.playbookScope)) {
      throw new UsageError(`--playbook-scope must be project, user, or plugin (got: ${out.playbookScope})`);
    }
  }
  out.playbookParams = parsePlaybookParams(out.playbookParams, out.playbook);
  return out;
}

/**
 * #3644: fold repeated `--param key=value` tokens into the playbook's
 * parameterValues. Splits on the FIRST `=`, so a value may itself contain `=`.
 * `prompt` is reserved: a prompt-wrapper playbook takes the prompt from the
 * positional argument, --prompt-file, or stdin.
 * @param {string[]} raw
 * @param {string|null} playbook
 * @returns {Record<string, string>|null} null when no --param was given.
 */
function parsePlaybookParams(raw, playbook) {
  if (raw.length === 0) return null;
  if (playbook === null) throw new UsageError('--param requires --playbook');
  const params = {};
  for (const pair of raw) {
    const eq = pair.indexOf('=');
    if (eq === -1) throw new UsageError(`--param must be key=value (got: ${pair})`);
    const key = pair.slice(0, eq).trim();
    if (key === '') throw new UsageError(`--param requires a non-empty key (got: ${pair})`);
    if (key === 'prompt') {
      throw new UsageError('--param prompt=... is not accepted; pass the prompt as an argument, with --prompt-file, or on stdin');
    }
    if (Object.hasOwn(params, key)) throw new UsageError(`--param ${key} given more than once`);
    params[key] = pair.slice(eq + 1);
  }
  return params;
}

function parseWaitTimeoutSeconds(raw) {
  const trimmed = String(raw).trim();
  if (trimmed === '') {
    throw new UsageError('--wait timeout must be a positive number of seconds');
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) {
    throw new UsageError(`--wait timeout must be a positive number of seconds (got: ${raw})`);
  }
  return n;
}

/**
 * Parse an upper limit, in seconds, on how long spawn waits through a planned
 * restart (#3928). `0` turns the wait off (today's short retry only).
 */
function parseRestartWaitSeconds(raw, label) {
  const trimmed = String(raw ?? '').trim();
  const n = Number(trimmed);
  if (trimmed === '' || !Number.isFinite(n) || n < 0 || n > MAX_RESTART_WAIT_SECONDS) {
    throw new UsageError(
      `${label} must be a number of seconds in 0..${MAX_RESTART_WAIT_SECONDS} (got: ${raw})`,
    );
  }
  return n;
}

/**
 * The caller's cap on the planned-restart wait, in ms, or null when none is set
 * (then the note's own deadline is the only limit). The flag wins over the env.
 */
function resolveRestartWaitLimitMs({ args, env }) {
  if (args.restartWaitSeconds !== null && args.restartWaitSeconds !== undefined) {
    return args.restartWaitSeconds * 1000;
  }
  const raw = env.KOOKR_SPAWN_RESTART_WAIT_SECONDS;
  if (raw === undefined || raw === '') return null;
  return parseRestartWaitSeconds(raw, 'KOOKR_SPAWN_RESTART_WAIT_SECONDS') * 1000;
}

/**
 * Resolve the parent task id to send to POST /api/tasks.
 *
 * Precedence:
 *   1. --no-parent-task         → null (intentionally detached)
 *   2. --parent-task-id <uuid>  → that value
 *   3. KOOKR_TASK_ID env var    → that value (the "auto-link" path)
 *   4. otherwise                → null
 *
 * Server-side validation (404 when the parent no longer exists) is preserved:
 * postTask will surface that error rather than the CLI silently dropping it.
 */
function resolveParentTaskId({ args, env }) {
  if (args.noParentTask) return null;
  if (args.parentTaskId !== null) return args.parentTaskId;
  const raw = env.KOOKR_TASK_ID;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed === '' ? null : trimmed;
}

class UsageError extends Error {}

// ---------- prompt resolution ----------

function readPromptFile(path, maxBytes) {
  try {
    const buf = readFileSync(path);
    if (buf.length > maxBytes) {
      throw new UsageError(
        `prompt file too large: ${buf.length} bytes > ${maxBytes} (raise KOOKR_SPAWN_MAX_PROMPT_BYTES to override)`,
      );
    }
    return buf.toString('utf-8');
  } catch (err) {
    if (err instanceof UsageError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new UsageError(`could not read --prompt-file ${path}: ${msg}`);
  }
}

/**
 * How long a playbook launch waits for the FIRST byte of piped stdin before it
 * gives up and launches without a prompt (#3861). A parent process that keeps
 * stdin open as a pipe and never writes would otherwise hang the spawn forever.
 * Once any byte arrives the read runs to EOF with no timeout, so a slow
 * producer's prompt is never cut short.
 */
const DEFAULT_PLAYBOOK_STDIN_FIRST_BYTE_TIMEOUT_MS = 5000;

const STDIN_TIMED_OUT = Symbol('stdin-timed-out');

const NO_PROMPT_MESSAGE = 'no prompt provided. Pass a positional argument, pipe stdin, or use --prompt-file.';

/**
 * Read all of `stream` as UTF-8. With `firstByteTimeoutMs`, resolve to
 * {@link STDIN_TIMED_OUT} (and destroy the stream so the process can exit)
 * when no chunk arrives in time.
 */
async function readStdin(stream, maxBytes, { firstByteTimeoutMs } = {}) {
  const chunks = [];
  let size = 0;
  const iterator = stream[Symbol.asyncIterator]();
  let next = iterator.next();
  if (firstByteTimeoutMs !== undefined) {
    let timer;
    const timedOut = new Promise((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout(STDIN_TIMED_OUT), firstByteTimeoutMs);
    });
    let first;
    try {
      first = await Promise.race([next, timedOut]);
    } finally {
      clearTimeout(timer);
    }
    if (first === STDIN_TIMED_OUT) {
      // Do not await iterator.return(): it queues behind the pending next(),
      // which never settles on a silent pipe. Destroy the stream instead and
      // swallow the rejection the abandoned next() may get from it.
      next.catch(() => {});
      if (typeof stream.destroy === 'function') stream.destroy();
      return STDIN_TIMED_OUT;
    }
    next = Promise.resolve(first);
  }
  for (;;) {
    const { value: chunk, done } = await next;
    if (done) break;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) {
      throw new UsageError(
        `stdin prompt exceeds ${maxBytes} bytes (raise KOOKR_SPAWN_MAX_PROMPT_BYTES to override)`,
      );
    }
    chunks.push(buf);
    next = iterator.next();
  }
  return Buffer.concat(chunks).toString('utf-8');
}

/**
 * Whether stdin is a pipe, file or /dev/null that may carry a prompt.
 * #3959: Node sets `isTTY` to `true` on a terminal and leaves it `undefined`
 * otherwise, never `false`, so test for "not a terminal" rather than
 * `isTTY === false`.
 */
function stdinMayCarryPrompt(stdin) {
  return Boolean(stdin) && !stdin.isTTY;
}

/**
 * Which prompt channel would win under resolvePrompt precedence.
 * Used by --dry-run reporting; does not read file/stdin contents.
 * @returns {'prompt-file'|'argv'|'stdin'|null}
 */
function resolvePromptSource(args, stdin) {
  if (args.promptFile !== null) return 'prompt-file';
  if (args.positional.length > 0) return 'argv';
  if (stdinMayCarryPrompt(stdin)) return 'stdin';
  return null;
}

/**
 * Resolve the prompt from one of: --prompt-file, positional argv, piped stdin.
 * Exactly one source wins. Rejects empty prompts and prompts containing NULs.
 *
 * #3644: with --playbook the prompt is optional — a playbook without a
 * `prompt` parameter is launched from its --param values alone. Then no source,
 * or an empty stdin (agents often run with stdin closed), resolves to null and
 * the server decides whether the playbook needs a prompt.
 *
 * #3861: for a playbook launch the stdin read also gives up when no byte
 * arrives within `stdinFirstByteTimeoutMs`, reports it through `warn`, and
 * resolves to null. Without --playbook stdin is the only prompt source, so the
 * read waits for EOF as before.
 * @returns {Promise<string|null>}
 */
async function resolvePrompt({
  args,
  stdin,
  env,
  warn = () => {},
  stdinFirstByteTimeoutMs = DEFAULT_PLAYBOOK_STDIN_FIRST_BYTE_TIMEOUT_MS,
}) {
  const maxBytes = parseMaxBytes(env.KOOKR_SPAWN_MAX_PROMPT_BYTES);
  const promptOptional = args.playbook !== null;
  let raw;
  let fromStdin = false;
  if (args.promptFile !== null) {
    raw = readPromptFile(args.promptFile, maxBytes);
  } else if (args.positional.length > 0) {
    raw = args.positional.join(' ');
  } else if (stdinMayCarryPrompt(stdin)) {
    raw = await readStdin(
      stdin,
      maxBytes,
      promptOptional ? { firstByteTimeoutMs: stdinFirstByteTimeoutMs } : {},
    );
    if (raw === STDIN_TIMED_OUT) {
      warn(
        `no data on stdin after ${stdinFirstByteTimeoutMs}ms; launching the playbook without a prompt `
        + '(pass </dev/null to skip this wait)',
      );
      return null;
    }
    fromStdin = true;
  } else if (promptOptional) {
    return null;
  } else {
    throw new UsageError(NO_PROMPT_MESSAGE);
  }
  const trimmed = raw.replace(/\s+$/, '');
  if (trimmed.trim().length === 0) {
    if (promptOptional && fromStdin) return null;
    // An empty stdin (`</dev/null`, a closed pipe) means no prompt was given.
    if (fromStdin) throw new UsageError(NO_PROMPT_MESSAGE);
    throw new UsageError('prompt is empty, aborting');
  }
  if (trimmed.indexOf('\0') !== -1) {
    throw new UsageError('prompt contains NUL byte, aborting');
  }
  return trimmed;
}

function parseMaxBytes(raw) {
  if (raw === undefined || raw === '') return DEFAULT_MAX_PROMPT_BYTES;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new UsageError(`KOOKR_SPAWN_MAX_PROMPT_BYTES must be a positive integer (got: ${raw})`);
  }
  return n;
}

// ---------- cwd resolution + validation ----------

function resolveCwd(explicit, pwd) {
  const raw = explicit ?? pwd;
  const abs = pathResolve(pwd, raw);
  let stat;
  try {
    stat = statSync(abs);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new UsageError(`cwd does not exist: ${abs} (${msg})`);
  }
  if (!stat.isDirectory()) {
    throw new UsageError(`cwd is not a directory: ${abs}`);
  }
  return abs;
}

/**
 * True when `dir` or one of its parents holds a `.git` entry (a directory in a
 * main checkout, a file in a linked worktree). No subprocess: a plain walk up.
 */
function isInsideGitCheckout(dir) {
  let current = dir;
  for (;;) {
    if (existsSync(join(current, '.git'))) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * Issue #3678: the spawn directory becomes the child's working directory and
 * Kookr project. A chain task that spawns its successor from its scratchpad
 * without -C starts the child outside the repository. Returns the warning to
 * print, or null when -C was given or the directory is inside a git checkout.
 */
function missingCwdWarning(explicitCwd, cwdAbs) {
  if (explicitCwd !== null) return null;
  if (isInsideGitCheckout(cwdAbs)) return null;
  return (
    `warning: no -C given and ${cwdAbs} is not inside a git checkout; the task will run there `
    + 'and take it as its project. Pass -C <repository checkout> to launch it in a repository.'
  );
}

// ---------- port / base-URL resolution ----------

function parsePortEnv(raw) {
  if (raw === undefined || raw === '') return { kind: 'unset' };
  const trimmed = String(raw).trim();
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { kind: 'invalid', raw: trimmed };
  }
  return { kind: 'valid', port };
}

function parseRetries(raw) {
  if (raw === undefined || raw === '') return DEFAULT_RETRIES;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_RETRIES) {
    throw new UsageError(
      `KOOKR_SPAWN_CONNECT_RETRIES must be an integer in 1..${MAX_RETRIES} (got: ${raw})`,
    );
  }
  return n;
}

/**
 * Default wall-clock sleep budget for the auto-detect sweep: (retries-1)
 * delays between attempts. Pure — used by selectProbeWaitBudget and tests.
 */
function defaultProbeBudgetMs(retries, retryDelayMs = RETRY_DELAY_MS) {
  const n = Number(retries);
  if (!Number.isInteger(n) || n < 1) return 0;
  return Math.max(0, (n - 1) * retryDelayMs);
}

/**
 * Parse KOOKR_SPAWN_REDEPLOY_WAIT_MS. Returns null when unset/invalid so the
 * caller can leave the default budget unchanged.
 */
function parseRedeployWaitMs(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > MAX_REDEPLOY_WAIT_MS) return null;
  return n;
}

/**
 * Pure wait-budget selection for the auto-detect health-probe loop (#1975).
 *
 * When deploy status says a redeploy is in progress (or a recent restart is
 * still within the blackout window), extend past the default connect-retry
 * budget. When status is unreachable mid-blackout, only extend if the
 * operator set KOOKR_SPAWN_REDEPLOY_WAIT_MS — otherwise leave the budget
 * unchanged so true outages still fail fast.
 *
 * @param {{
 *   defaultBudgetMs: number,
 *   deploying: boolean | null,
 *   lastRestartAt?: string | null,
 *   nowMs?: number,
 *   redeployWaitMsEnv?: string | undefined,
 *   redeployBudgetMs?: number,
 *   recentRestartWindowMs?: number,
 * }} p
 * @returns {{ budgetMs: number, reason: 'default' | 'deploying' | 'recent_restart' | 'env_fallback' }}
 */
function selectProbeWaitBudget(p) {
  const defaultBudgetMs = Math.max(0, Number(p.defaultBudgetMs) || 0);
  const redeployBudgetMs =
    typeof p.redeployBudgetMs === 'number' && Number.isFinite(p.redeployBudgetMs)
      ? Math.max(0, p.redeployBudgetMs)
      : DEFAULT_REDEPLOY_WAIT_MS;
  const windowMs =
    typeof p.recentRestartWindowMs === 'number' && Number.isFinite(p.recentRestartWindowMs)
      ? Math.max(0, p.recentRestartWindowMs)
      : RECENT_RESTART_WINDOW_MS;
  const nowMs = typeof p.nowMs === 'number' && Number.isFinite(p.nowMs) ? p.nowMs : Date.now();

  if (p.deploying === true) {
    return { budgetMs: Math.max(defaultBudgetMs, redeployBudgetMs), reason: 'deploying' };
  }

  if (typeof p.lastRestartAt === 'string' && p.lastRestartAt.length > 0) {
    const t = Date.parse(p.lastRestartAt);
    if (Number.isFinite(t)) {
      const age = nowMs - t;
      if (age >= 0 && age <= windowMs) {
        return {
          budgetMs: Math.max(defaultBudgetMs, redeployBudgetMs),
          reason: 'recent_restart',
        };
      }
    }
  }

  // Status unreachable (null) or explicitly not deploying: env-only extension
  // when mid-blackout deploy/status itself is down.
  if (p.deploying === null) {
    const envBudget = parseRedeployWaitMs(p.redeployWaitMsEnv);
    if (envBudget !== null) {
      return { budgetMs: Math.max(defaultBudgetMs, envBudget), reason: 'env_fallback' };
    }
  }

  return { budgetMs: defaultBudgetMs, reason: 'default' };
}

async function probeHealth(baseUrl, timeoutMs) {
  try {
    const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return false;
    const body = await res.json();
    // Shape discriminator: the field must exist and be a non-empty string.
    // `serverStartedAt` has been on /api/health long enough to survive
    // mixed-version rollout windows — unlike `build.version`, which is newer.
    return typeof body?.serverStartedAt === 'string' && body.serverStartedAt.length > 0;
  } catch {
    return false;
  }
}

/**
 * Best-effort GET /api/deploy/status. Returns null when unreachable or
 * malformed so callers can fall back to the default probe budget.
 *
 * @returns {Promise<{ deploying: boolean, lastRestartAt: string | null } | null>}
 */
async function probeDeployStatus(baseUrl, timeoutMs = DEPLOY_STATUS_TIMEOUT_MS) {
  try {
    const res = await fetch(`${baseUrl}/api/deploy/status`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const body = await res.json();
    if (body === null || typeof body !== 'object') return null;
    // Error-shaped 200s (git fetch failed, etc.) may omit `deploying`. Treat
    // that as unknown (null) so env-fallback can still apply — do not invent
    // "not deploying" from a missing field.
    if (typeof body.deploying !== 'boolean') return null;
    return {
      deploying: body.deploying,
      lastRestartAt:
        typeof body.lastRestart === 'string' && body.lastRestart.length > 0
          ? body.lastRestart
          : typeof body.lastRestartAt === 'string' && body.lastRestartAt.length > 0
            ? body.lastRestartAt
            : null,
    };
  } catch {
    return null;
  }
}

/**
 * Probe deploy status on every auto-detect port. Prefer a response that
 * reports deploying=true; otherwise the first reachable status; else null.
 */
async function probeDeployStatusAny(
  ports = PORTS_TO_TRY,
  timeoutMs = DEPLOY_STATUS_TIMEOUT_MS,
) {
  const results = await Promise.all(
    ports.map((port) => probeDeployStatus(`http://127.0.0.1:${port}`, timeoutMs)),
  );
  for (const r of results) {
    if (r && r.deploying) return r;
  }
  for (const r of results) {
    if (r) return r;
  }
  return null;
}

/**
 * Resolve the base URL of a running Kookr server, or return an
 * error-shaped result describing why not.
 *
 * Priority:
 *   1. KOOKR_API_BASE_URL — verbatim.
 *   2. KOOKR_PORT — http://127.0.0.1:<port>
 *   3. Concurrent sweep of PORTS_TO_TRY. After BOTH probes resolve:
 *        - both responded → ambiguous, exit 3 with a message
 *        - exactly one responded → use it
 *        - neither → retry the sweep up to N times with delay, then exit 3
 *          (#1975: when deploy/status reports a redeploy in progress, keep
 *          probing past the default budget with a stderr wait message)
 */
async function resolveBaseUrl({
  env,
  sleep = defaultSleep,
  now = Date.now,
  log = defaultLog,
  restartWaitLimitMs = null,
  // #3928: off unless the caller opts in. `kookr signal` and `kookr issue`
  // share this resolver, and a signal must spool and exit at once during a
  // restart, so only spawn's main() passes the on-disk note reader.
  lookupRestartIntent = () => null,
} = {}) {
  if (env.KOOKR_API_BASE_URL && env.KOOKR_API_BASE_URL.trim() !== '') {
    const base = env.KOOKR_API_BASE_URL.trim().replace(/\/+$/, '');
    return resolveExplicitBaseUrl({ baseUrl: base, env, sleep, now, log, restartWaitLimitMs, lookupRestartIntent });
  }
  const portEnv = parsePortEnv(env.KOOKR_PORT);
  if (portEnv.kind === 'invalid') {
    return { kind: 'invalid_port', raw: portEnv.raw };
  }
  if (portEnv.kind === 'valid') {
    return resolveExplicitBaseUrl({
      baseUrl: `http://127.0.0.1:${portEnv.port}`,
      env,
      sleep,
      now,
      log,
      restartWaitLimitMs,
      lookupRestartIntent,
    });
  }
  const retries = parseRetries(env.KOOKR_SPAWN_CONNECT_RETRIES);
  const startMs = now();
  const restartWait = createRestartWaitTracker({
    lookup: () => lookupRestartIntent({ env, port: null, now: now() }),
    limitMs: restartWaitLimitMs,
    now,
    startMs,
    log,
  });
  let selected = selectProbeWaitBudget({
    defaultBudgetMs: defaultProbeBudgetMs(retries),
    deploying: false,
    redeployWaitMsEnv: env.KOOKR_SPAWN_REDEPLOY_WAIT_MS,
  });
  let attempts = 0;

  while (true) {
    const probes = await Promise.all(
      PORTS_TO_TRY.map((port) => probeHealth(`http://127.0.0.1:${port}`, PROBE_TIMEOUT_MS)),
    );
    const up = PORTS_TO_TRY.filter((_, i) => probes[i]);
    if (up.length === 2) {
      return { kind: 'ambiguous', ports: PORTS_TO_TRY };
    }
    if (up.length === 1) {
      return withRestartWait(
        { kind: 'auto', baseUrl: `http://127.0.0.1:${up[0]}`, port: up[0] },
        restartWait.summary('recovered'),
      );
    }

    attempts += 1;

    // While still on the default budget, re-probe deploy/status each sweep so
    // a slow first probe or a late `deploying: true` can still extend wait.
    // Once extended, keep the chosen budget (do not shrink mid-loop).
    if (selected.reason === 'default') {
      const status = await probeDeployStatusAny(PORTS_TO_TRY, DEPLOY_STATUS_TIMEOUT_MS);
      const next = selectProbeWaitBudget({
        defaultBudgetMs: defaultProbeBudgetMs(retries),
        deploying: status === null ? null : status.deploying,
        lastRestartAt: status?.lastRestartAt ?? null,
        nowMs: now(),
        redeployWaitMsEnv: env.KOOKR_SPAWN_REDEPLOY_WAIT_MS,
      });
      if (next.reason !== 'default') {
        selected = next;
        log(
          `kookr spawn: waiting for redeploy (${selected.reason}; budget ${selected.budgetMs}ms)...`,
        );
      }
    }

    // #3928: a planned-restart note keeps the loop alive past both budgets
    // above; with no note this is always false and today's timing is unchanged.
    const waitingOnRestart = restartWait.step() === 'wait';

    const elapsed = Math.max(0, now() - startMs);
    const underDefaultAttempts = attempts < retries;
    const underExtendedBudget = selected.reason !== 'default' && elapsed < selected.budgetMs;
    if (!underDefaultAttempts && !underExtendedBudget && !waitingOnRestart) {
      break;
    }
    await sleep(RETRY_DELAY_MS);
  }
  return withRestartWait({ kind: 'none', ports: PORTS_TO_TRY, attempts }, restartWait.summary());
}

/**
 * Explicit base URL (KOOKR_API_BASE_URL / KOOKR_PORT): today spawn POSTs at
 * once without probing. Worker tasks always run with KOOKR_API_BASE_URL set,
 * so they are the callers a planned restart hurts most (#3928). When the URL
 * is local and the note for its port says a restart is in progress, check
 * /api/health first and wait through the restart like the auto-detect sweep.
 * Otherwise nothing changes and no extra request is made — including for a
 * note that is already stale: it can linger for hours after a failed deploy,
 * and gating every POST on it would turn a slow-but-up server into a false
 * "deploy failed" alert.
 */
async function resolveExplicitBaseUrl({ baseUrl, env, sleep, now, log, restartWaitLimitMs, lookupRestartIntent }) {
  const explicit = { kind: 'explicit', baseUrl };
  const port = loopbackPortOf(baseUrl);
  if (port === null) return explicit;
  const startMs = now();
  const lookup = () => lookupRestartIntent({ env, port, now: now() });
  if (classifyRestartIntent(lookup(), startMs).state !== 'in-progress') return explicit;

  const retries = parseRetries(env.KOOKR_SPAWN_CONNECT_RETRIES);
  const restartWait = createRestartWaitTracker({ lookup, limitMs: restartWaitLimitMs, now, startMs, log });
  let attempts = 0;
  while (true) {
    if (await probeHealth(baseUrl, PROBE_TIMEOUT_MS)) {
      // A healthy server wins over the note: the deploy clears it only after
      // its readiness gate, so the API can answer while the note is still there.
      return withRestartWait(explicit, restartWait.summary('recovered'));
    }
    attempts += 1;
    const waitingOnRestart = restartWait.step() === 'wait';
    if (attempts >= retries && !waitingOnRestart) break;
    await sleep(RETRY_DELAY_MS);
  }
  return withRestartWait({ kind: 'none', ports: [port], attempts }, restartWait.summary());
}

/** Port of a loopback base URL, or null for a remote host or a bad URL. */
function loopbackPortOf(baseUrl) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    return null;
  }
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname)) return null;
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

/**
 * Read the planned-restart note from local disk: the note for one port, or the
 * most relevant one across the auto-detect ports (an in-progress note on either
 * port beats a stale one; expired orphans are skipped).
 */
function defaultLookupRestartIntent({ env, port = null, now = Date.now() }) {
  if (port !== null) return readRestartIntent(resolveKookrDir({ port, env }));
  return firstRestartIntentAcrossPorts(PORTS_TO_TRY, { env, now })?.intent ?? null;
}

function withRestartWait(result, restartWait) {
  return restartWait ? { ...result, restartWait } : result;
}

/**
 * Track one planned-restart wait (#3928). After each failed health sweep the
 * caller asks `step()` whether to keep probing:
 *   - 'wait': a note says a restart is in progress and the caller's limit has
 *     not passed (a progress line is logged every 30 seconds), or the note it
 *     was waiting on just disappeared — the deploy clears the note once the new
 *     server is ready, so one more probe settles the race.
 *   - 'stop': the note went stale (a failed deploy), the limit passed, or the
 *     note disappeared and the extra probe still failed.
 *   - 'none': no note was ever seen; the caller keeps today's retry rules.
 * A 'stop' never cuts the caller's default retries short.
 * `summary()` returns null when no note was seen, so callers add nothing.
 */
function createRestartWaitTracker({ lookup, limitMs, now, startMs, log }) {
  let seen = null;
  let outcome = null;
  let lastLogMs = null;
  let graceUsed = false;
  return {
    step() {
      const nowMs = now();
      const intent = lookup();
      const { state, ageMs } = classifyRestartIntent(intent, nowMs);
      if (state === 'in-progress') {
        seen = intent;
        const waitedMs = Math.max(0, nowMs - startMs);
        if (limitMs !== null && waitedMs >= limitMs) {
          outcome = 'limit_reached';
          return 'stop';
        }
        if (lastLogMs === null || nowMs - lastLogMs >= RESTART_PROGRESS_LOG_INTERVAL_MS) {
          lastLogMs = nowMs;
          log(
            `kookr spawn: Kookr is restarting, ${intent.reason} started ${formatAge(ageMs)} ago, waiting` +
            (limitMs !== null ? ` (limit ${formatAge(limitMs)})` : '') +
            '...',
          );
        }
        return 'wait';
      }
      if (state === 'stale') {
        seen = intent;
        outcome = 'stale';
        return 'stop';
      }
      if (seen === null) return 'none';
      if (!graceUsed) {
        graceUsed = true;
        return 'wait';
      }
      outcome = 'cleared';
      return 'stop';
    },
    summary(finalOutcome = outcome) {
      if (seen === null) return null;
      const nowMs = now();
      return {
        outcome: finalOutcome ?? 'cleared',
        waitedMs: Math.max(0, nowMs - startMs),
        ...restartIntentJson(seen, nowMs),
      };
    },
  };
}

// ---------- #3928: lost-launch operator alert ----------

/** Mirror of defaultOperatorSignalDir in src/observability/signal-delivery/operator-signal.ts. */
function operatorSignalDir(env) {
  const override = typeof env.KOOKR_OPERATOR_SIGNAL_DIR === 'string' ? env.KOOKR_OPERATOR_SIGNAL_DIR.trim() : '';
  if (override) return override;
  const home = env.HOME ?? env.USERPROFILE ?? homedir();
  return join(home, '.kookr', 'playbook-state', 'operator-signals');
}

/** Mirror of signalFileName in src/observability/signal-delivery/operator-signal.ts. */
function operatorSignalFileName(key) {
  const base = key
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|-+$/g, '')
    .slice(0, 120);
  return `${base || 'signal'}.json`;
}

function promptFirstLine(prompt) {
  const line = String(prompt ?? '').split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
  return line.length > LOST_LAUNCH_TITLE_MAX_CHARS
    ? `${line.slice(0, LOST_LAUNCH_TITLE_MAX_CHARS - 1)}…`
    : line;
}

/**
 * Write one operator alert naming a launch that a failed or over-long restart
 * cost (#3928). Plain JS on purpose: this runs exactly while dist/ may be
 * mid-rebuild, so it cannot import the TypeScript writer. The file matches the
 * operator-signal.v1 schema the delivery service reads.
 *
 * The key is per launch and per restart (prompt + cwd + claimed issue, plus the
 * note's startedAt), and an existing file is left alone: a feeder that retries
 * the same lost launch must not re-page the operator on every attempt.
 *
 * @returns {{ path: string, written: boolean } | { error: string }}
 */
function writeLostLaunchAlert({ env, prompt, cwd, claimIssue, claimIssues = [], claimRepo, restartWait, now = Date.now() }) {
  try {
    const issues = Array.isArray(claimIssues) && claimIssues.length > 0
      ? claimIssues
      : (claimIssue !== null && claimIssue !== undefined ? [claimIssue] : []);
    const identityIssues = issues.length > 1 ? issues.join(',') : (issues[0] ?? '');
    const identity = createHash('sha256')
      .update(`${prompt}\0${cwd}\0${claimRepo ?? ''}\0${identityIssues}`)
      .digest('hex')
      .slice(0, 16);
    const key = `spawn-launch-lost:${identity}:${restartWait.startedAt ?? 'unknown'}`;
    const dir = operatorSignalDir(env);
    const path = join(dir, operatorSignalFileName(key));
    if (existsSync(path)) return { path, written: false };
    const issueLabel = issues.length === 1
      ? ` (issue #${issues[0]}${claimRepo ? ` in ${claimRepo}` : ''})`
      : issues.length > 1
        ? ` (issues ${issues.map((n) => `#${n}`).join(', ')}${claimRepo ? ` in ${claimRepo}` : ''})`
        : '';
    const detailIssueLine = issues.length === 1
      ? `Claimed issue: #${issues[0]}${claimRepo ? ` (${claimRepo})` : ''}`
      : issues.length > 1
        ? `Claimed issues: ${issues.map((n) => `#${n}`).join(', ')}${claimRepo ? ` (${claimRepo})` : ''}`
        : null;
    const why = restartWait.outcome === 'stale'
      ? `the restart (${restartWait.reason}) started ${formatAge(restartWait.ageMs)} ago and never came back — the deploy looks failed`
      : `Kookr was still restarting (${restartWait.reason}) when spawn's wait limit passed after ${formatAge(restartWait.waitedMs)}`;
    const signal = {
      schemaVersion: OPERATOR_SIGNAL_SCHEMA,
      key,
      kind: 'alert',
      source: 'kookr-spawn',
      title: `Launch lost during a Kookr restart${issueLabel}: ${promptFirstLine(prompt) || '(empty prompt)'}`,
      detail: [
        `kookr spawn could not launch this task: ${why}.`,
        `Working directory: ${cwd}`,
        ...(detailIssueLine ? [detailIssueLine] : []),
        'No task was created. Re-run the spawn once Kookr is back.',
      ].join('\n'),
      createdAt: new Date(now).toISOString(),
    };
    mkdirSync(dir, { recursive: true });
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(signal, null, 2), 'utf8');
    renameSync(tmp, path);
    return { path, written: true };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * --json only: merge `extra` into the `details` of every envelope written to
 * `out`. Lets the restart-wait facts reach every success envelope (there are a
 * dozen exit points after base-URL resolution) without threading a parameter
 * through each one.
 */
function withJsonDetails(out, extra) {
  return {
    log(line) {
      let parsed = null;
      try {
        parsed = JSON.parse(line);
      } catch {
        // not an envelope
      }
      if (parsed && typeof parsed === 'object' && parsed.details && typeof parsed.details === 'object') {
        parsed.details = { ...parsed.details, ...extra };
        return out.log(JSON.stringify(parsed));
      }
      return out.log(line);
    },
    error: (...a) => out.error(...a),
  };
}

function defaultSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function defaultLog(msg) {
  console.error(msg);
}

// ---------- auth ----------

// Issue #708: when the server binds to a non-loopback host it requires a bearer
// token on state-changing requests (POST /api/tasks). Read it from
// KOOKR_API_TOKEN and send it as `Authorization: Bearer <token>`. Loopback
// servers ignore the header, so it is always safe to attach when present.
function apiAuthHeaders(env = process.env) {
  const token = env.KOOKR_API_TOKEN && env.KOOKR_API_TOKEN.trim();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// ---------- HTTP POST ----------

/**
 * `kookr spawn --queue` (issue #3933): store the POST /api/tasks body in the
 * server's ready queue instead of launching it. One POST; the entry key is the
 * body's idempotency key, so the server answers a repeat with the same entry.
 */
async function enqueueReadyLaunch({ args, baseUrl, body, out, err, exit }) {
  const fail = (exitCode, code, message, details) => {
    if (args.json) return exitJson({ out, exit, exitCode, ok: false, code, message, details });
    err.error(`kookr-spawn: ${message}`);
    return exit(exitCode);
  };
  let res;
  let json = null;
  try {
    res = await fetch(`${baseUrl}/api/ready-queue`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Kookr-Launch-Source': 'cli',
        'User-Agent': `kookr-spawn/${CLI_VERSION} node/${process.versions.node}`,
        ...apiAuthHeaders(),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    const text = await res.text();
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return fail(
      EXIT_SERVER_ERROR,
      'SERVER_ERROR',
      `request failed: ${msg}. ` + (args.dedupe === 'skip' && args.idempotencyKey === null
        ? 'The entry may have been stored; check `kookr queue list` before re-running.'
        : `Re-running the same command is safe: the server keeps one entry per idempotency key (${body.idempotencyKey}).`),
      { baseUrl, idempotencyKey: body.idempotencyKey },
    );
  }
  if (res.status === 404 && !json?.code) {
    return fail(EXIT_SERVER_ERROR, 'SERVER_ERROR', 'this Kookr server has no ready queue; update Kookr or launch without --queue', { status: 404, baseUrl });
  }
  if (res.status !== 200 && res.status !== 201) {
    return fail(EXIT_SERVER_ERROR, 'SERVER_ERROR', json?.error ?? `HTTP ${res.status}`, { status: res.status, baseUrl, body: json });
  }
  const entry = json?.entry ?? {};
  const position = typeof json?.position === 'number' ? json.position : null;
  const message = json?.created === false
    ? `Already queued as ${entry.id} (state ${entry.state})`
    : `Queued ${entry.id}${position !== null ? ` at position ${position}` : ''}; Kookr starts it when a slot is free`;
  if (args.json) {
    return exitJson({ out, exit, exitCode: EXIT_OK, ok: true, code: 'QUEUED', message, details: { entry, position, created: json?.created !== false } });
  }
  out.log(`${message}. See: kookr queue list`);
  return exit(EXIT_OK);
}

/**
 * A 5xx leaves the task's existence ambiguous (the server may have created it
 * before the failure), so it is reconcilable via an idempotent re-POST. 429
 * (backpressure) and 4xx (client error) are definitive — the task was NOT
 * created — so they are not reconciled here.
 */
function isReconcilableStatus(status) {
  return typeof status === 'number' && status >= 500 && status <= 599;
}

/**
 * 5xx error codes where the server definitively refused the launch BEFORE
 * creating a task and an immediate retry/reconcile cannot resolve the cause
 * (operator or agent action is required — e.g. running the disk-reclaim skill
 * for `data_directory_disk_critical`). Unlike generic 5xx or transient
 * `event_loop_saturated`, these are clear refusals rather than ambiguous
 * outcomes: no task was created, so we skip both keyed re-POST retries and the
 * keyless reconcile probe and surface the refusal directly (still exit 4).
 */
const DEFINITE_REFUSAL_5XX_CODES = new Set([
  'data_directory_disk_critical',
  // The pinned agent's binary failed its preflight and an on-the-spot
  // re-check; the server re-probes it in the background.
  'agent_unavailable',
]);

/**
 * Extract a structured server error code from a parsed JSON error body.
 * Prefers `body.code` and falls back to `body.reason` when non-empty.
 */
function extractServerErrorCode(body) {
  if (!body || typeof body !== 'object') return null;
  if (typeof body.code === 'string' && body.code.trim().length > 0) return body.code.trim();
  if (typeof body.reason === 'string' && body.reason.trim().length > 0) return body.reason.trim();
  return null;
}

/**
 * True when a 5xx response carries a known pre-creation refusal code (such as
 * `data_directory_disk_critical`), meaning the server definitely did not create
 * a task and retrying immediately will not fix the underlying condition.
 */
function isDefiniteServerRefusal(result) {
  if (!result || result.kind !== 'server_error') return false;
  if (!isReconcilableStatus(result.status)) return false;
  const code = extractServerErrorCode(result.body);
  return code !== null && DEFINITE_REFUSAL_5XX_CODES.has(code);
}

/**
 * Format a `server_error` result as a single-line summary preserving the HTTP
 * status, structured server error code (when present), and error message without
 * redundant `HTTP 502: HTTP 502` duplication.
 */
function formatServerErrorSummary(result) {
  const statusLabel = typeof result?.status === 'number' ? `HTTP ${result.status}` : 'server error';
  const serverCode = extractServerErrorCode(result?.body);
  const header = serverCode ? `${statusLabel} ${serverCode}` : statusLabel;
  const rawMessage = typeof result?.message === 'string' ? result.message.trim() : '';
  const hasDistinctMessage = rawMessage.length > 0 && rawMessage !== statusLabel;
  return hasDistinctMessage ? `${header}: ${rawMessage}` : header;
}

/**
 * Extract a retry hint (ms) from a server response so the reconcile loop can
 * honor `Retry-After`. Prefers explicit body fields (`retryAfterMs` from the
 * burst-limit shape, `retryAfterSeconds` from the 503 saturation shape) and
 * falls back to the numeric `Retry-After` header (seconds). Returns null when
 * no usable hint is present. See docs/reference/spawn-contract.md.
 */
function parseRetryAfterMs(headerValue, body) {
  const bodyMs = body?.retryAfterMs;
  if (typeof bodyMs === 'number' && Number.isFinite(bodyMs) && bodyMs > 0) {
    return Math.ceil(bodyMs);
  }
  const bodySec = body?.retryAfterSeconds;
  if (typeof bodySec === 'number' && Number.isFinite(bodySec) && bodySec > 0) {
    return Math.ceil(bodySec * 1000);
  }
  if (typeof headerValue === 'string' && headerValue.trim() !== '') {
    const secs = Number(headerValue.trim());
    if (Number.isFinite(secs) && secs >= 0) return Math.ceil(secs * 1000);
  }
  return null;
}

/**
 * Delay before the next reconcile re-POST: honor an explicit `Retry-After`
 * hint when the server gave one, otherwise exponential backoff, both capped at
 * RECONCILE_MAX_DELAY_MS.
 */
function reconcileDelayMs(attempt, retryAfterMs) {
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(RECONCILE_MAX_DELAY_MS, retryAfterMs);
  }
  const backoff = RECONCILE_BASE_DELAY_MS * 2 ** attempt;
  return Math.min(RECONCILE_MAX_DELAY_MS, backoff);
}

/**
 * Build the JSON body that POST /api/tasks would receive. Shared by the real
 * launch path and --dry-run so the preview matches the wire payload exactly.
 */
function buildTaskPostBody({
  prompt,
  cwd,
  agent = null,
  effort = null,
  model = null,
  modelTier = null,
  profile = null,
  claudeAccount = null,
  chrome = false,
  criteria = null,
  disableDedup = false,
  metadataIntent = null,
  parentTaskId = null,
  autoCloseOnSignal = null,
  unattended = false,
  idempotencyKey = null,
  claimIssue = null,
  claimIssues = null,
  claimRepo = null,
  playbook = null,
  playbookScope = null,
  playbookParams = null,
}) {
  // #3644: a playbook launch may carry no prompt (see resolvePrompt).
  const body = prompt === null ? { cwd } : { prompt, cwd };
  if (playbook) {
    body.playbook = {
      path: playbook,
      ...(playbookScope ? { scope: playbookScope } : {}),
      ...(playbookParams ? { parameterValues: playbookParams } : {}),
    };
  }
  if (criteria) body.criteria = criteria;
  if (agent) body.agentType = agent;
  if (effort) body.effort = effort;
  if (model) body.model = model;
  if (modelTier) body.modelTier = modelTier;
  if (profile) body.profile = profile;
  if (claudeAccount) body.claudeAccount = claudeAccount;
  if (chrome) body.chrome = true;
  if (disableDedup) body.disableDedup = true;
  if (metadataIntent) body.metadata = { intent: metadataIntent };
  if (parentTaskId) body.parentTaskId = parentTaskId;
  // null = unspecified → let the server inherit the parent's policy.
  if (autoCloseOnSignal !== null) body.autoCloseOnSignal = autoCloseOnSignal;
  if (unattended) body.unattended = true;
  if (idempotencyKey) body.idempotencyKey = idempotencyKey;
  const rawClaims = Array.isArray(claimIssues) && claimIssues.length > 0
    ? claimIssues
    : (claimIssue !== null ? [claimIssue] : []);
  const uniqueClaims = [];
  const seenClaims = new Set();
  for (const n of rawClaims) {
    if (seenClaims.has(n)) continue;
    seenClaims.add(n);
    uniqueClaims.push(n);
  }
  if (uniqueClaims.length === 1) {
    body.claimIssue = {
      number: uniqueClaims[0],
      ...(claimRepo ? { repo: claimRepo } : {}),
    };
  } else if (uniqueClaims.length > 1) {
    body.claimIssues = uniqueClaims.map((number) => ({
      number,
      ...(claimRepo ? { repo: claimRepo } : {}),
    }));
  }
  return body;
}

/**
 * #1768: read-only pre-launch dedupe via GET /api/tasks + taskMatchesSpawn.
 * Mirrors the server's active-duplicate interrupt without POSTing.
 * Returns:
 *   { kind: 'match', task }
 *   { kind: 'none' }
 *   { kind: 'error', message }
 */
async function findActiveDuplicate({ baseUrl, prompt, cwd, agentType = null, fetchTasksImpl = fetchTasks }) {
  const res = await fetchTasksImpl(baseUrl);
  if (res.kind !== 'ok') {
    return { kind: 'error', message: res.message };
  }
  const normalizedPrompt = normalizePromptFileReferences(prompt, cwd);
  const match = res.tasks.find((task) =>
    taskMatchesSpawn(task, { prompt, normalizedPrompt, cwd, agentType }),
  );
  return match ? { kind: 'match', task: match } : { kind: 'none' };
}

/**
 * Whether a dry-run (or real) spawn should treat a matching active task as
 * blocked under the caller's --dedupe mode. Interactive warn confirmation is
 * not offered in dry-run — there is nothing to create after "yes" — so TTY
 * warn is reported as a non-blocking preview note (exit 0) rather than exit 5.
 * JSON / non-interactive warn still blocks with exit 5, matching a real spawn.
 */
function shouldBlockDuplicate({ dedupe, json, stdin }) {
  if (dedupe === 'skip') return false;
  if (dedupe === 'block') return true;
  // warn: block when non-interactive or --json (same as confirmDuplicateSpawn)
  if (json) return true;
  if (!stdin || stdin.isTTY !== true) return true;
  return false;
}

/**
 * #1768: dry-run terminal path — discovery + prompt resolution already done.
 * Runs the read-only dedupe check, prints the preview (or JSON envelope), and
 * exits without any POST /api/tasks.
 */
async function renderDryRun({
  args,
  baseUrl,
  prompt,
  cwdAbs,
  promptSource,
  body,
  parentTaskId,
  out,
  err,
  exit,
  stdin,
  fetchTasksImpl = fetchTasks,
}) {
  // #3644: a promptless playbook launch has nothing to match on the client;
  // the server still dedupes on the interpolated playbook prompt.
  const dedupeProbe = prompt === null
    ? { kind: 'none' }
    : await findActiveDuplicate({
        baseUrl,
        prompt,
        cwd: cwdAbs,
        agentType: args.agent,
        fetchTasksImpl,
      });

  if (dedupeProbe.kind === 'error') {
    const message = `dry-run dedupe check failed: ${dedupeProbe.message}`;
    if (args.json) {
      return exitJson({
        out,
        exit,
        exitCode: EXIT_SERVER_ERROR,
        ok: false,
        code: 'SERVER_ERROR',
        message,
        details: { dryRun: true, baseUrl, cwd: cwdAbs, promptSource },
      });
    }
    err.error(`kookr-spawn: ${message}`);
    return exit(EXIT_SERVER_ERROR);
  }

  const matchingTask = dedupeProbe.kind === 'match' ? dedupeProbe.task : null;
  const block = matchingTask !== null && shouldBlockDuplicate({
    dedupe: args.dedupe,
    json: args.json,
    stdin,
  });

  const details = {
    dryRun: true,
    baseUrl,
    cwd: cwdAbs,
    promptSource,
    dedupe: args.dedupe,
    duplicate: matchingTask !== null,
    matchingTask: matchingTask
      ? {
          id: matchingTask.id ?? null,
          status: matchingTask.status ?? null,
          cwd: matchingTask.cwd ?? null,
          agentType: matchingTask.agentType ?? null,
        }
      : null,
    parentTaskId,
    body,
  };

  if (block) {
    const message = args.dedupe === 'block'
      ? 'Duplicate active prompt blocked by --dedupe=block (dry-run)'
      : 'Duplicate active prompt blocked in non-interactive dry-run';
    if (args.json) {
      return exitJson({
        out,
        exit,
        exitCode: EXIT_DUPLICATE_BLOCKED,
        ok: false,
        code: 'DUPLICATE_BLOCKED',
        message,
        details,
      });
    }
    err.error(formatDuplicateWarning({ task: matchingTask }));
    err.error(
      args.dedupe === 'block'
        ? 'kookr-spawn: duplicate active prompt blocked by --dedupe=block.'
        : 'kookr-spawn: duplicate active prompt blocked in non-interactive mode. Re-run with --dedupe=skip to keep it as an intentional duplicate.',
    );
    // Still print the would-be body on stderr-adjacent stdout so operators
    // can inspect the payload that would have been sent.
    out.log(formatDryRunPreview({ baseUrl, cwdAbs, promptSource, body, matchingTask, dedupe: args.dedupe, blocked: true }));
    return exit(EXIT_DUPLICATE_BLOCKED);
  }

  if (args.json) {
    return exitJson({
      out,
      exit,
      exitCode: EXIT_OK,
      ok: true,
      code: 'DRY_RUN',
      message: matchingTask
        ? 'Dry-run: would create task (active duplicate present; not blocked)'
        : 'Dry-run: would create task (not launched)',
      details,
    });
  }

  out.log(formatDryRunPreview({
    baseUrl,
    cwdAbs,
    promptSource,
    body,
    matchingTask,
    dedupe: args.dedupe,
    blocked: false,
  }));
  return exit(EXIT_OK);
}

function formatDryRunPreview({ baseUrl, cwdAbs, promptSource, body, matchingTask, dedupe, blocked }) {
  const lines = [
    blocked
      ? 'dry-run: would create task — blocked by active duplicate (not launched)'
      : 'dry-run: would create task (not launched)',
    `  server:        ${baseUrl}`,
    `  cwd:           ${cwdAbs}`,
    `  prompt_source: ${promptSource ?? 'unknown'}`,
    `  dedupe:        ${dedupe}`,
  ];
  if (matchingTask) {
    lines.push(
      `  match:         task ${matchingTask.id ?? 'unknown'} (${matchingTask.status ?? 'active'})`,
    );
  } else {
    lines.push('  match:         none');
  }
  lines.push('  body:', JSON.stringify(body, null, 2).replace(/^/gm, '    '));
  return lines.join('\n');
}

async function postTask({ baseUrl, prompt, cwd, agent, effort = null, model = null, modelTier = null, profile = null, claudeAccount = null, chrome = false, criteria, disableDedup = false, metadataIntent = null, parentTaskId = null, autoCloseOnSignal = null, unattended = false, idempotencyKey = null, claimIssue = null, claimIssues = null, claimRepo = null, playbook = null, playbookScope = null, playbookParams = null }) {
  const body = buildTaskPostBody({
    prompt,
    cwd,
    agent,
    effort,
    model,
    modelTier,
    profile,
    claudeAccount,
    chrome,
    criteria,
    disableDedup,
    metadataIntent,
    parentTaskId,
    autoCloseOnSignal,
    unattended,
    idempotencyKey,
    claimIssue,
    claimIssues,
    claimRepo,
    playbook,
    playbookScope,
    playbookParams,
  });

  const res = await fetch(`${baseUrl}/api/tasks`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Kookr-Launch-Source': 'cli',
      'User-Agent': `kookr-spawn/${CLI_VERSION} node/${process.versions.node}`,
      ...apiAuthHeaders(),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(POST_TIMEOUT_MS),
  });

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // leave as null, fall through to error path below
  }

  if (!res.ok && res.status !== 200) {
    const msg = json?.error ?? (text || `HTTP ${res.status}`);
    // Keep the parsed body: a 429 backpressure rejection (#1526 Phase C)
    // carries the capacity ledger, which the error renderer turns into a
    // "why was this refused" breakdown. `retryAfterMs` (#1591) surfaces the
    // server's `Retry-After` hint so the reconcile loop can honor it.
    return {
      kind: 'server_error',
      status: res.status,
      message: msg,
      body: json,
      retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after'), json),
    };
  }

  if (json?.duplicate === true) {
    const task = json.task ?? {};
    return { kind: 'duplicate', task };
  }

  // Success path — server returns the task object at 201, or the wrapped
  // { task, duplicate: true } at 200 (handled above). An idempotency-key
  // replay (#1526) is also a 200, but flattened like the 201 shape with an
  // extra `idempotentReplay: true` field mixed in — it falls through to this
  // same "created" branch by design, so `formatSuccess`/`--json` output can
  // read `task.idempotentReplay` without a separate result kind.
  return { kind: 'created', task: json, queued: Boolean(json?.queued) };
}

/**
 * POST a task, reconciling ambiguous outcomes (#1591). A network/timeout error
 * or a 5xx response leaves the task's existence unknown; when `idempotencyKey`
 * is set the same-key re-POST is safe (replay-or-create), so we retry with
 * backoff up to `retries` times, honoring any `Retry-After` hint. Without a key
 * the outcome stays ambiguous and we surface the failure as before (the caller
 * must not risk a duplicate launch). 429 backpressure and other 4xx are
 * definitive and returned unchanged. `onRetry` receives per-attempt telemetry
 * for operator-facing logging.
 */
async function postTaskWithReconcile({
  postArgs,
  idempotencyKey = null,
  sleep = defaultSleep,
  retries = RECONCILE_MAX_RETRIES,
  onRetry = () => {},
}) {
  const canReconcile = Boolean(idempotencyKey);
  for (let attempt = 0; ; attempt++) {
    let result;
    try {
      result = await postTask(postArgs);
    } catch (err) {
      // Network error or client-side timeout: the task may or may not exist.
      if (canReconcile && attempt < retries) {
        const delayMs = reconcileDelayMs(attempt, null);
        onRetry({
          attempt: attempt + 1,
          reason: err instanceof Error ? err.message : String(err),
          delayMs,
        });
        await sleep(delayMs);
        continue;
      }
      throw err;
    }
    if (
      result.kind === 'server_error' &&
      isReconcilableStatus(result.status) &&
      !isDefiniteServerRefusal(result) &&
      canReconcile &&
      attempt < retries
    ) {
      const delayMs = reconcileDelayMs(attempt, result.retryAfterMs);
      onRetry({ attempt: attempt + 1, reason: formatServerErrorSummary(result), delayMs });
      await sleep(delayMs);
      continue;
    }
    return result;
  }
}

// ---------- wait polling ----------

async function fetchSnapshot(baseUrl) {
  let res;
  try {
    res = await fetch(`${baseUrl}/api/snapshot`, {
      headers: apiAuthHeaders(),
      signal: AbortSignal.timeout(WAIT_READ_TIMEOUT_MS),
    });
  } catch (err) {
    return { kind: 'error', message: err instanceof Error ? err.message : String(err) };
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    return { kind: 'error', message: 'invalid JSON from /api/snapshot' };
  }
  if (!res.ok) {
    return { kind: 'error', message: json?.error ?? (text || `HTTP ${res.status}`) };
  }
  if (!Array.isArray(json)) {
    return { kind: 'error', message: 'unexpected /api/snapshot response (expected an array)' };
  }
  return { kind: 'ok', agents: json };
}

async function fetchTasks(baseUrl) {
  let res;
  try {
    res = await fetch(`${baseUrl}/api/tasks`, {
      headers: apiAuthHeaders(),
      signal: AbortSignal.timeout(WAIT_READ_TIMEOUT_MS),
    });
  } catch (err) {
    return { kind: 'error', message: err instanceof Error ? err.message : String(err) };
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    return { kind: 'error', message: 'invalid JSON from /api/tasks' };
  }
  if (!res.ok) {
    return { kind: 'error', message: json?.error ?? (text || `HTTP ${res.status}`) };
  }
  if (!Array.isArray(json)) {
    return { kind: 'error', message: 'unexpected /api/tasks response (expected an array)' };
  }
  return { kind: 'ok', tasks: json };
}

// ---------- #1573: no-key reconcile probe ----------

/** Two cwds are equivalent if they differ only by trailing slashes. */
function cwdEquivalent(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const strip = (s) => s.replace(/\/+$/, '');
  return strip(a) === strip(b);
}

// Mirror of the server's src/server/prompt-file-paths.ts: existing relative
// file tokens under cwd are rewritten to their absolute resolved path before a
// task's `userPrompt` is stored. The probe must apply the SAME transform to the
// prompt it sent before comparing, or a prompt naming a real file (very common
// in agent prompts) would never match this spawn's own task — a false "no task
// created" that could then invite the duplicate this feature exists to prevent.
// Keep in sync with normalizePromptFileReferences server-side.
const FILE_REFERENCE_PATTERN =
  /(^|[\s([{'"`])((?:\.\.?\/)?(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+|(?:\.\.?\/)?[A-Za-z0-9._-]+\.[A-Za-z0-9._-]+)(?=$|[\s)\]}'"`:;,.!?])/g;

function normalizePromptFileReferences(prompt, cwd) {
  if (typeof prompt !== 'string' || typeof cwd !== 'string') return prompt;
  return prompt.replace(FILE_REFERENCE_PATTERN, (match, prefix, candidate) => {
    let resolved;
    try {
      resolved = pathResolve(cwd, candidate);
    } catch {
      return match;
    }
    return existsSync(resolved) ? `${prefix}${resolved}` : match;
  });
}

/**
 * Does an existing `/api/tasks` record look like the task this spawn tried to
 * create? Matches on the ACTIVE (non-terminal) state, the working directory,
 * the agent type (only when the caller pinned one), and the prompt.
 *
 * The server stores the caller's text as `userPrompt` — which is exactly
 * `normalizePromptFileReferences(sentPrompt, cwd)` (no launch-context
 * injection) — and the injected/guarded launch text as `prompt`. So the
 * reliable comparison is the caller's *normalized* prompt against `userPrompt`;
 * `normalizedPrompt` must be precomputed by the caller. We keep raw-prompt
 * fallbacks for a server that did not populate `userPrompt`.
 *
 * IMPORTANT (#1573): a prompt+cwd match is NOT proof this spawn created the
 * task — a concurrent spawn with the same prompt+cwd matches identically. The
 * caller must therefore treat a match as an ambiguous "already exists", never
 * as a fresh "created".
 */
function taskMatchesSpawn(task, { prompt, normalizedPrompt = prompt, cwd, agentType = null }) {
  if (!task || typeof task !== 'object') return false;
  const status = typeof task.status === 'string' ? task.status : null;
  if (status && TERMINAL_TASK_STATUSES.has(status)) return false;
  if (!cwdEquivalent(task.cwd, cwd)) return false;
  if (agentType && typeof task.agentType === 'string' && task.agentType !== agentType) return false;
  const authored = typeof task.userPrompt === 'string' ? task.userPrompt : null;
  if (authored !== null && (authored === normalizedPrompt || authored === prompt)) return true;
  // Fallback for servers that don't populate `userPrompt`: `task.prompt` may
  // carry prepended launch-context/guardrail text, so allow a suffix match on
  // the normalized (or raw) prompt in addition to equality.
  const raw = typeof task.prompt === 'string' ? task.prompt : null;
  if (raw !== null) {
    if (raw === normalizedPrompt || raw === prompt) return true;
    if (raw.startsWith(normalizedPrompt) || raw.endsWith(normalizedPrompt)) return true;
    if (raw.startsWith(prompt) || raw.endsWith(prompt)) return true;
  }
  return false;
}

/**
 * #1573: after an ambiguous create failure (a client timeout or a 5xx) with NO
 * idempotency key to make a re-POST safe, learn whether the task actually
 * landed by doing a bounded, READ-ONLY `GET /api/tasks` probe. The probe
 * creates nothing, so it can never introduce a duplicate — the one guarantee a
 * keyless re-POST cannot give. Read failures retry with the same backoff the
 * re-POST path uses.
 *
 * Returns exactly one of:
 *  - `{ kind: 'matched', task }`   — an active task matches this spawn (ambiguous: may be a concurrent spawn's)
 *  - `{ kind: 'absent' }`          — a probe succeeded and found no match (the task was NOT created)
 *  - `{ kind: 'unknown', message }`— every probe attempt errored (existence still unknown)
 */
async function reconcileViaTaskProbe({
  baseUrl,
  prompt,
  cwd,
  agentType = null,
  fetchTasksImpl = fetchTasks,
  sleep = defaultSleep,
  retries = RECONCILE_MAX_RETRIES,
  onRetry = () => {},
}) {
  // Normalize once (existsSync/resolve is filesystem work) — matches what the
  // server stored as `userPrompt`.
  const normalizedPrompt = normalizePromptFileReferences(prompt, cwd);
  let lastError = 'unknown error';
  for (let attempt = 0; ; attempt++) {
    const res = await fetchTasksImpl(baseUrl);
    if (res.kind === 'ok') {
      const match = res.tasks.find((task) => taskMatchesSpawn(task, { prompt, normalizedPrompt, cwd, agentType }));
      return match ? { kind: 'matched', task: match } : { kind: 'absent' };
    }
    lastError = res.message;
    if (attempt >= retries) return { kind: 'unknown', message: lastError };
    const delayMs = reconcileDelayMs(attempt, null);
    onRetry({ attempt: attempt + 1, reason: res.message, delayMs });
    await sleep(delayMs);
  }
}

function classifyWaitState(agent) {
  const taskStatus = typeof agent?.taskStatus === 'string'
    ? agent.taskStatus
    : (typeof agent?.status === 'string' ? agent.status : null);
  if (agent?.pendingSignal?.kind === 'completion_ready') {
    return { kind: 'completion_ready', status: taskStatus };
  }
  if (taskStatus && TERMINAL_TASK_STATUSES.has(taskStatus)) {
    return { kind: 'terminal', status: taskStatus };
  }
  return { kind: 'pending', status: taskStatus };
}

async function waitForTaskReady({
  baseUrl,
  taskId,
  timeoutMs = null,
  pollIntervalMs = WAIT_POLL_INTERVAL_MS,
  sleep = defaultSleep,
  now = () => Date.now(),
} = {}) {
  const deadline = timeoutMs === null ? null : now() + timeoutMs;
  for (;;) {
    if (deadline !== null && now() >= deadline) {
      return { kind: 'timeout' };
    }
    const snapshot = await fetchSnapshot(baseUrl);
    if (snapshot.kind === 'error') {
      return { kind: 'server_error', message: snapshot.message };
    }
    const agent = snapshot.agents.find((candidate) => candidate?.taskId === taskId);
    if (agent) {
      const state = classifyWaitState(agent);
      if (state.kind !== 'pending') {
        return { ...state, agent };
      }
    }
    const tasks = await fetchTasks(baseUrl);
    if (tasks.kind === 'error') {
      return { kind: 'server_error', message: tasks.message };
    }
    const task = tasks.tasks.find((candidate) => candidate?.id === taskId);
    if (task) {
      const state = classifyWaitState(task);
      if (state.kind !== 'pending') {
        return { ...state, agent: task };
      }
    }
    if (deadline !== null && now() >= deadline) {
      return { kind: 'timeout' };
    }
    const sleepMs = deadline === null ? pollIntervalMs : Math.min(pollIntervalMs, deadline - now());
    if (sleepMs <= 0) return { kind: 'timeout' };
    await sleep(sleepMs);
  }
}

function formatWaitOutcome(result) {
  if (result.kind === 'completion_ready') {
    return '✓ Task signaled completion-ready';
  }
  if (result.kind === 'terminal' && result.status === 'completed') {
    return '✓ Task completed';
  }
  if (result.kind === 'terminal') {
    return `kookr-spawn: task reached terminal state: ${result.status}`;
  }
  if (result.kind === 'timeout') {
    return 'kookr-spawn: --wait timed out before the task was completion-ready or terminal';
  }
  return `kookr-spawn: failed while waiting: ${result.message}`;
}

async function waitAndExit({ args, task, baseUrl, out, err, exit, sleep, now }) {
  if (!args.wait) return exit(EXIT_OK);
  const taskId = task?.id;
  if (typeof taskId !== 'string' || taskId.length === 0) {
    err.error('kookr-spawn: server response did not include a task id to wait for');
    return exit(EXIT_SERVER_ERROR);
  }
  const timeoutMs = args.waitTimeoutSeconds === null ? null : args.waitTimeoutSeconds * 1000;
  const waitResult = await waitForTaskReady({ baseUrl, taskId, timeoutMs, sleep, ...(now ? { now } : {}) });
  const message = formatWaitOutcome(waitResult);
  if (waitResult.kind === 'completion_ready') {
    out.log(message);
    return exit(EXIT_OK);
  }
  if (waitResult.kind === 'terminal' && waitResult.status === 'completed') {
    out.log(message);
    return exit(EXIT_OK);
  }
  err.error(message);
  if (waitResult.kind === 'timeout') return exit(EXIT_WAIT_TIMEOUT);
  return exit(EXIT_SERVER_ERROR);
}

/**
 * #3580: the --json counterpart of waitAndExit. Every --json success exit used
 * to emit its envelope and exit 0 immediately, silently ignoring --wait — so a
 * caller scripting `--wait --json` read "exit 0" as "child done" while the
 * worker was still running (the reconcile-probe recovered path made this bite
 * on a slow cold launch). With --wait, poll first and emit ONE envelope whose
 * ok/code/exit code reflect the wait outcome (0 done, 6 timeout, 4 failed),
 * keeping the base envelope's details plus a `wait` block. Without --wait the
 * envelope is unchanged.
 */
async function exitJsonAfterWait({ args, task, baseUrl, out, exit, sleep, now, message, details }) {
  if (!args.wait) {
    return exitJson({ out, exit, exitCode: EXIT_OK, ok: true, code: 'OK', message, details });
  }
  const taskId = task?.id;
  if (typeof taskId !== 'string' || taskId.length === 0) {
    return exitJson({
      out,
      exit,
      exitCode: EXIT_SERVER_ERROR,
      ok: false,
      code: 'SERVER_ERROR',
      message: 'server response did not include a task id to wait for',
      details,
    });
  }
  const timeoutMs = args.waitTimeoutSeconds === null ? null : args.waitTimeoutSeconds * 1000;
  const waitResult = await waitForTaskReady({ baseUrl, taskId, timeoutMs, sleep, ...(now ? { now } : {}) });
  const wait = {
    outcome: waitResult.kind,
    status: waitResult.status ?? null,
    ...(waitResult.kind === 'server_error' ? { error: waitResult.message } : {}),
  };
  const done = waitResult.kind === 'completion_ready'
    || (waitResult.kind === 'terminal' && waitResult.status === 'completed');
  if (done) {
    return exitJson({
      out,
      exit,
      exitCode: EXIT_OK,
      ok: true,
      code: 'OK',
      message: `${message}; ${waitResult.kind === 'completion_ready' ? 'task signaled completion-ready' : 'task completed'}`,
      details: { ...details, wait },
    });
  }
  const timedOut = waitResult.kind === 'timeout';
  return exitJson({
    out,
    exit,
    exitCode: timedOut ? EXIT_WAIT_TIMEOUT : EXIT_SERVER_ERROR,
    ok: false,
    code: timedOut ? 'WAIT_TIMEOUT' : waitResult.kind === 'terminal' ? 'TASK_TERMINAL' : 'SERVER_ERROR',
    message: formatWaitOutcome(waitResult).replace(/^kookr-spawn: /, ''),
    details: { ...details, wait },
  });
}

// ---------- output rendering ----------

function formatSuccess({ task, baseUrl, queued }) {
  const id = task?.id ?? '';
  const agent = task?.agentType ?? '';
  const cwd = task?.cwd ?? '';
  const parent = typeof task?.parentTaskId === 'string' && task.parentTaskId.length > 0
    ? task.parentTaskId
    : null;
  // #1526 Phase B: an idempotency-key replay returns the SAME task an
  // earlier attempt already created — say so, instead of claiming a fresh
  // "Task created".
  const status = task?.idempotentReplay
    ? '↺ Task already exists (idempotent replay)'
    : queued ? '⌛ Task queued' : '✓ Task created';
  const lines = [`task_id=${id}`];
  if (parent) lines.push(`parent_task_id=${parent}`);
  lines.push(
    status,
    `   agent:  ${agent}`,
    `   cwd:    ${cwd}`,
    `   server: ${baseUrl}`,
    `   open:   ${baseUrl}/#/tasks/${id}`,
  );
  // Issue #1936: plan-quota admission rotated off claude-code onto an alternate.
  if (task?.admission === 'rotated' && task?.reason === 'plan_quota') {
    const from = task.fromAgent ?? 'claude-code';
    const to = task.toAgent ?? agent;
    lines.push(`   admission: rotated (plan_quota) ${from} → ${to}`);
    if (typeof task.resetsAt === 'string' && task.resetsAt.length > 0) {
      lines.push(`   plan quota resets: ${task.resetsAt}`);
    }
  }
  if (parent) {
    lines.push(`   parent: ${baseUrl}/#/tasks/${parent}`);
  }
  return lines.join('\n');
}

function formatDedup({ task, baseUrl }) {
  const id = task?.id ?? '';
  return [
    `task_id=${id}`,
    'ℹ active task already exists for this prompt + cwd',
    `   open: ${baseUrl}/#/tasks/${id}`,
  ].join('\n');
}

/**
 * #1573: render an ambiguous create outcome that a read-only reconcile probe
 * resolved to an existing active task. Deliberately says "recovered", not
 * "created": the match may be a concurrent spawn's task with the same
 * prompt+cwd, so we never claim this spawn authored it.
 */
function formatReconcileRecovered({ task, baseUrl }) {
  const id = task?.id ?? '';
  return [
    `task_id=${id}`,
    'ℹ active task already exists for this prompt + cwd (recovered via reconcile probe after an ambiguous create)',
    `   open: ${baseUrl}/#/tasks/${id}`,
  ].join('\n');
}

function formatDuplicateWarning({ task }) {
  const id = task?.id ?? 'unknown';
  const status = task?.status ?? 'active';
  const cwd = task?.cwd ?? 'unknown cwd';
  const age = formatTaskAge(task?.createdAt);
  return `WARN: prompt matches active task ${id}${age ? ` (${status}, ${age}, repo: ${cwd})` : ` (${status}, repo: ${cwd})`}`;
}

function formatTaskAge(createdAt) {
  if (typeof createdAt !== 'string' && typeof createdAt !== 'number') return '';
  const then = new Date(createdAt).getTime();
  if (!Number.isFinite(then)) return '';
  const ageMs = Math.max(0, Date.now() - then);
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 1) return 'running <1 min';
  if (minutes < 60) return `running ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return rem === 0 ? `running ${hours}h` : `running ${hours}h ${rem}m`;
}

/**
 * Backpressure rejection codes a 429 body may carry (#1526 Phase C / C3,
 * #1630 host-load, #1894/#1936 plan-quota). Keep in sync with launch-service
 * error codes.
 */
const BACKPRESSURE_CODES = new Set([
  'pending_queue_full',
  'spawn_burst_limit',
  'host_load_admission',
  'quota_headroom_admission',
]);

/**
 * Render a 429 backpressure body (#1526 Phase C / C3, #1630, #1894/#1936) as a
 * multi-line "why" breakdown from the capacity ledger / quota fields the
 * server attached, so the operator sees WHAT is occupying the slots and —
 * for plan-quota — WHEN to retry, instead of a bare error string.
 * Returns null when the body is not a recognizable backpressure shape.
 */
function formatBackpressure429(body) {
  if (!body || !BACKPRESSURE_CODES.has(body.code)) return null;
  const lines = [`kookr-spawn: launch refused (${body.code}): ${body.error ?? 'server backpressure'}`];
  if (body.code === 'quota_headroom_admission') {
    // Structured plan-quota reject (issue #1936): surface admission/reason so
    // supervisors/feeder can log without re-parsing free text.
    if (body.admission || body.reason) {
      lines.push(
        `   admission: ${body.admission ?? 'rejected'}` +
        (body.reason ? ` (reason: ${body.reason})` : ''),
      );
    }
    if (typeof body.maxUtilization === 'number' || typeof body.threshold === 'number') {
      lines.push(
        `   plan utilization: ${body.maxUtilization ?? '?'}% ` +
        `(threshold ${body.threshold ?? '?'}%)`,
      );
    }
    if (typeof body.resetsAt === 'string' && body.resetsAt.length > 0) {
      lines.push(`   retry after binding window resets: ${body.resetsAt}`);
    } else {
      lines.push('   retry once plan quota resets (no reset timestamp in response)');
    }
    return lines.join('\n');
  }
  const cap = body.capacity;
  if (cap && typeof cap === 'object') {
    const byClass = cap.byClass ?? {};
    lines.push(
      `   capacity: ${cap.active}/${cap.maxActiveTasks} slots occupied ` +
      `(working ${byClass.working ?? '?'}, awaiting-ack ${byClass.finishedAwaitingAck ?? '?'}, ` +
      `hung-suspect ${byClass.hungSuspect ?? '?'}, launching ${byClass.launching ?? '?'})`,
    );
    const queueLimit = typeof body.maxPendingTasks === 'number' ? `/${body.maxPendingTasks}` : '';
    lines.push(`   pending queue: ${cap.pendingQueueDepth}${queueLimit} task(s)`);
  }
  if (body.code === 'spawn_burst_limit') {
    const windowMin = typeof body.windowMs === 'number' ? Math.round(body.windowMs / 60_000) : '?';
    const retrySec = typeof body.retryAfterMs === 'number' ? Math.max(1, Math.ceil(body.retryAfterMs / 1000)) : '?';
    lines.push(
      `   burst budget: ${body.limit} launches per ${windowMin}m for source "${body.source}"; retry in ~${retrySec}s`,
    );
  } else if (body.code === 'host_load_admission') {
    lines.push(
      `   host load: ${body.loadPerCpu ?? '?'}/core (threshold ${body.maxLoadPerCpu ?? '?'}); ` +
      'retry once load drops',
    );
  } else {
    lines.push('   free a slot (complete/abort a task) or raise maxPendingTasks, then retry');
  }
  return lines.join('\n');
}

/**
 * Print the server-error message. If the server returned 404 and we sent a
 * parentTaskId, surface a targeted hint about --no-parent-task / --parent-task-id
 * instead of the generic "server returned 404: ..." form. Shared between the
 * initial-POST and dedupe-retry call sites so the wording stays in sync.
 * A 429 backpressure body (#1526 Phase C) renders as the full capacity
 * breakdown; the caller still exits non-zero (EXIT_SERVER_ERROR).
 */
function reportServerError({ result, baseUrl, parentTaskId, err }) {
  if (result.status === 404 && parentTaskId) {
    err.error(
      `kookr-spawn: parent task ${parentTaskId} not found on server (${baseUrl}).\n` +
      `Re-run with --no-parent-task to launch detached, or --parent-task-id <uuid> to override.`,
    );
    return;
  }
  if (result.status === 429) {
    const rendered = formatBackpressure429(result.body);
    if (rendered) {
      err.error(rendered);
      return;
    }
  }
  if (isDefiniteServerRefusal(result)) {
    const serverCode = extractServerErrorCode(result.body);
    const statusLabel = `HTTP ${result.status}`;
    const rawMessage = typeof result.message === 'string' ? result.message.trim() : '';
    const hasDistinctMessage = rawMessage.length > 0 && rawMessage !== statusLabel;
    err.error(
      hasDistinctMessage
        ? `kookr-spawn: launch refused (${statusLabel} ${serverCode}): ${rawMessage}`
        : `kookr-spawn: launch refused (${statusLabel} ${serverCode})`,
    );
    return;
  }
  const serverCode = extractServerErrorCode(result.body);
  const codeSuffix = serverCode ? ` (${serverCode})` : '';
  err.error(`kookr-spawn: server returned ${result.status}${codeSuffix}: ${result.message}`);
}

function buildReconcileFailureDetails({ baseUrl, reconciled, serverError, ambiguityReason }) {
  return {
    baseUrl,
    reconciled,
    ...(serverError
      ? {
          status: serverError.status,
          ...(serverError.code ? { serverCode: serverError.code } : {}),
          serverMessage: serverError.message,
        }
      : ambiguityReason
        ? { reason: ambiguityReason }
        : {}),
  };
}

/**
 * #1573: terminal handler for an ambiguous KEYLESS create failure (client
 * timeout or 5xx, no idempotency key). Runs the read-only reconcile probe and
 * renders a definitive outcome instead of the old "Check the dashboard" bail:
 *
 *  - probe matched  → the task exists. Ambiguous (may be a concurrent spawn's),
 *                     so honor --dedupe=block; otherwise report it as recovered
 *                     (exit 0), never as a fresh "created".
 *  - probe absent   → no task was created (exit non-zero, unambiguous message).
 *  - probe unknown  → existence still unverifiable (exit non-zero); only here do
 *                     we fall back to advising a dashboard check.
 */
async function renderNoKeyReconcile({
  args,
  baseUrl,
  prompt,
  cwd,
  agentType,
  ambiguityReason,
  serverError = null,
  out,
  err,
  exit,
  sleep,
  now,
}) {
  // #1573: --dedupe=skip intends a NEW task even when a sibling exists, so a
  // prompt+cwd probe match is almost certainly that pre-existing sibling — not
  // this spawn's task. The probe therefore cannot confirm success here; report
  // it honestly and point at --idempotency-key (the only key-safe reconcile).
  if (args.dedupe === 'skip') {
    const baseMessage =
      'could not confirm a task was created — under --dedupe=skip a prompt+cwd match cannot ' +
      'be distinguished from a pre-existing sibling. Pass --idempotency-key so a retry can reconcile safely.';
    if (args.json) {
      const jsonMessage = ambiguityReason
        ? `could not confirm a task was created — the create request failed (${ambiguityReason}), ` +
          'and under --dedupe=skip a prompt+cwd match cannot be distinguished from a pre-existing sibling. ' +
          'Pass --idempotency-key so a retry can reconcile safely.'
        : baseMessage;
      return exitJson({
        out,
        exit,
        exitCode: EXIT_SERVER_ERROR,
        ok: false,
        code: 'SERVER_ERROR',
        message: jsonMessage,
        details: buildReconcileFailureDetails({ baseUrl, reconciled: false, serverError, ambiguityReason }),
      });
    }
    err.error(`kookr-spawn: ambiguous launch outcome (${ambiguityReason}).`);
    err.error(`kookr-spawn: ${baseMessage}`);
    return exit(EXIT_SERVER_ERROR);
  }

  const probe = await reconcileViaTaskProbe({
    baseUrl,
    prompt,
    cwd,
    agentType,
    sleep,
    onRetry: args.json
      ? undefined
      : ({ attempt, reason, delayMs }) => {
          err.error(
            `kookr-spawn: ambiguous launch outcome (${ambiguityReason}); probing ` +
            `GET /api/tasks to reconcile (attempt ${attempt}/${RECONCILE_MAX_RETRIES}, ` +
            `retry in ${Math.ceil(delayMs / 1000)}s)…`,
          );
        },
  });

  if (probe.kind === 'matched') {
    if (args.dedupe === 'block') {
      if (args.json) {
        return exitJson({
          out,
          exit,
          exitCode: EXIT_DUPLICATE_BLOCKED,
          ok: false,
          code: 'DUPLICATE_BLOCKED',
          message: 'Matching active task recovered via reconcile probe; blocked by --dedupe=block',
          details: taskDetails({ task: probe.task, baseUrl }),
        });
      }
      err.error(formatDuplicateWarning({ task: probe.task }));
      err.error('kookr-spawn: matching active task recovered via reconcile probe; blocked by --dedupe=block.');
      return exit(EXIT_DUPLICATE_BLOCKED);
    }
    // #3580: the recovered task is the one to wait on — honor --wait exactly
    // like the created path (0 done, 6 timeout, 4 failed) instead of exiting 0
    // while the worker is still running. It may be a concurrent sibling's task
    // with the same prompt+cwd; waiting on it matches the --dedupe=skip
    // duplicate path.
    if (args.json) {
      return exitJsonAfterWait({
        args,
        task: probe.task,
        baseUrl,
        out,
        exit,
        sleep,
        now,
        message: 'Active task recovered via reconcile probe (ambiguous create outcome)',
        details: { ...taskDetails({ task: probe.task, baseUrl }), reconciled: true },
      });
    }
    out.log(formatReconcileRecovered({ task: probe.task, baseUrl }));
    return waitAndExit({ args, task: probe.task, baseUrl, out, err, exit, sleep, now });
  }

  if (probe.kind === 'absent') {
    const reasonPart = ambiguityReason ? ` (${ambiguityReason})` : '';
    const message =
      `no task was created — the create request failed${reasonPart} and a reconcile probe found no matching active task.`;
    if (args.json) {
      return exitJson({
        out,
        exit,
        exitCode: EXIT_SERVER_ERROR,
        ok: false,
        code: 'SERVER_ERROR',
        message,
        details: buildReconcileFailureDetails({ baseUrl, reconciled: true, serverError, ambiguityReason }),
      });
    }
    err.error(`kookr-spawn: ${message}`);
    return exit(EXIT_SERVER_ERROR);
  }

  // probe.kind === 'unknown' — genuinely unverifiable.
  const createPart = ambiguityReason ? ` after create failed (${ambiguityReason})` : '';
  const message = `could not verify whether a task was created${createPart} — reconcile probe failed (${probe.message}).`;
  if (args.json) {
    return exitJson({
      out,
      exit,
      exitCode: EXIT_SERVER_ERROR,
      ok: false,
      code: 'SERVER_ERROR',
      message,
      details: buildReconcileFailureDetails({ baseUrl, reconciled: false, serverError, ambiguityReason }),
    });
  }
  err.error(`kookr-spawn: ${message}`);
  err.error(`Inspect the dashboard at ${baseUrl} to confirm before re-running.`);
  return exit(EXIT_SERVER_ERROR);
}

function formatPromptDiff(existingPrompt, newPrompt) {
  const existingLines = String(existingPrompt ?? '').split('\n');
  const newLines = String(newPrompt ?? '').split('\n');
  const max = Math.max(existingLines.length, newLines.length);
  const lines = ['--- existing active task prompt', '+++ requested prompt'];
  for (let i = 0; i < max; i++) {
    const oldLine = existingLines[i];
    const newLine = newLines[i];
    if (oldLine === newLine) {
      if (oldLine !== undefined) lines.push(` ${oldLine}`);
      continue;
    }
    if (oldLine !== undefined) lines.push(`-${oldLine}`);
    if (newLine !== undefined) lines.push(`+${newLine}`);
  }
  return lines.join('\n');
}

function emitJson(out, { ok, code, message, details = {} }) {
  out.log(JSON.stringify({ ok, code, message, details }));
}

function exitJson({ out, exit, exitCode, ok, code, message, details }) {
  emitJson(out, { ok, code, message, details });
  return exit(exitCode);
}

function taskDetails({ task = {}, baseUrl, queued = false }) {
  const taskId = task?.id ?? null;
  const parentTaskId = typeof task?.parentTaskId === 'string' && task.parentTaskId.length > 0
    ? task.parentTaskId
    : null;
  return {
    taskId,
    parentTaskId,
    queued,
    // #1526 Phase B: true when this response replayed an earlier attempt's
    // task (same --idempotency-key) instead of creating a new one.
    idempotentReplay: Boolean(task?.idempotentReplay),
    task: {
      id: taskId,
      agentType: task?.agentType ?? null,
      cwd: task?.cwd ?? null,
      status: task?.status ?? null,
      parentTaskId,
    },
    baseUrl,
    openUrl: taskId ? `${baseUrl}/#/tasks/${taskId}` : null,
    parentUrl: parentTaskId ? `${baseUrl}/#/tasks/${parentTaskId}` : null,
  };
}

function createLineReader(stdin) {
  const iterator = stdin[Symbol.asyncIterator]();
  let buffered = '';
  return async function readPromptLine() {
    for (;;) {
      const newline = buffered.search(/\r?\n/);
      if (newline !== -1) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(buffered[newline] === '\r' && buffered[newline + 1] === '\n' ? newline + 2 : newline + 1);
        return line;
      }
      const next = await iterator.next();
      if (next.done) {
        if (buffered.length === 0) return null;
        const line = buffered;
        buffered = '';
        return line;
      }
      buffered += Buffer.isBuffer(next.value) ? next.value.toString('utf-8') : String(next.value);
    }
  };
}

async function confirmDuplicateSpawn({ task, prompt, stdin, out, err }) {
  err.error(formatDuplicateWarning({ task }));
  if (!stdin || stdin.isTTY !== true) {
    err.error('kookr-spawn: duplicate active prompt blocked in non-interactive mode. Re-run with --dedupe=skip to keep it as an intentional duplicate.');
    return false;
  }

  const readPromptLine = createLineReader(stdin);
  for (;;) {
    out.log('Continue spawning a duplicate? [y/N/show diff]');
    const answer = (await readPromptLine())?.trim().toLowerCase() ?? '';
    if (answer === 'y' || answer === 'yes') return true;
    if (answer === 'show diff' || answer === 'diff' || answer === 'd') {
      out.log(formatPromptDiff(task?.prompt, prompt));
      continue;
    }
    return false;
  }
}

// ---------- main ----------

async function main({
  argv = process.argv.slice(2),
  env = process.env,
  stdin = process.stdin,
  cwd = process.cwd(),
  out = console,
  err = console,
  exit = process.exit,
  sleep = defaultSleep,
  now,
  lookupRestartIntent = defaultLookupRestartIntent,
  stdinFirstByteTimeoutMs = DEFAULT_PLAYBOOK_STDIN_FIRST_BYTE_TIMEOUT_MS,
} = {}) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (e instanceof UsageError) {
      if (argv.includes('--json')) {
        return exitJson({
          out,
          exit,
          exitCode: EXIT_USER_ERROR,
          ok: false,
          code: 'USER_ERROR',
          message: e.message,
          details: { subcommand: 'spawn' },
        });
      }
      err.error(`kookr-spawn: ${e.message}`);
      err.error('Try --help.');
      return exit(EXIT_USER_ERROR);
    }
    throw e;
  }
  if (args.help) {
    if (args.json) {
      return exitJson({
        out,
        exit,
        exitCode: EXIT_OK,
        ok: true,
        code: 'OK',
        message: 'Help',
        details: { help: HELP_TEXT },
      });
    }
    out.log(HELP_TEXT);
    return exit(EXIT_OK);
  }

  let prompt;
  let cwdAbs;
  try {
    prompt = await resolvePrompt({
      args,
      stdin,
      env,
      warn: (message) => err.error(`kookr-spawn: ${message}`),
      stdinFirstByteTimeoutMs,
    });
    cwdAbs = resolveCwd(args.cwd, cwd);
  } catch (e) {
    if (e instanceof UsageError) {
      if (args.json) {
        return exitJson({
          out,
          exit,
          exitCode: EXIT_USER_ERROR,
          ok: false,
          code: 'USER_ERROR',
          message: e.message,
          details: { subcommand: 'spawn' },
        });
      }
      err.error(`kookr-spawn: ${e.message}`);
      return exit(EXIT_USER_ERROR);
    }
    throw e;
  }
  // Issue #3678: --json keeps stderr quiet, so the warning rides in the
  // envelope's details (every exit point after this one) instead.
  const cwdWarning = missingCwdWarning(args.cwd, cwdAbs);
  if (cwdWarning !== null) {
    if (args.json) out = withJsonDetails(out, { cwdWarning });
    else err.error(`kookr-spawn: ${cwdWarning}`);
  }

  let resolved;
  try {
    resolved = await resolveBaseUrl({
      env,
      sleep,
      now,
      log: (msg) => err.error(msg),
      restartWaitLimitMs: resolveRestartWaitLimitMs({ args, env }),
      lookupRestartIntent,
    });
  } catch (e) {
    if (e instanceof UsageError) {
      if (args.json) {
        return exitJson({
          out,
          exit,
          exitCode: EXIT_USER_ERROR,
          ok: false,
          code: 'USER_ERROR',
          message: e.message,
          details: { subcommand: 'spawn' },
        });
      }
      err.error(`kookr-spawn: ${e.message}`);
      return exit(EXIT_USER_ERROR);
    }
    throw e;
  }

  if (resolved.kind === 'invalid_port') {
    if (args.json) {
      return exitJson({
        out,
        exit,
        exitCode: EXIT_USER_ERROR,
        ok: false,
        code: 'USER_ERROR',
        message: `KOOKR_PORT must be an integer in 1..65535 (got: ${resolved.raw})`,
        details: { raw: resolved.raw },
      });
    }
    err.error(`kookr-spawn: KOOKR_PORT must be an integer in 1..65535 (got: ${resolved.raw})`);
    return exit(EXIT_USER_ERROR);
  }
  if (resolved.kind === 'ambiguous') {
    if (args.json) {
      return exitJson({
        out,
        exit,
        exitCode: EXIT_NO_SERVER,
        ok: false,
        code: 'NO_SERVER',
        message: `both Kookr instances are running on :${resolved.ports[0]} and :${resolved.ports[1]}`,
        details: { ports: resolved.ports },
      });
    }
    err.error(
      `kookr-spawn: both Kookr instances are running on :${resolved.ports[0]} and :${resolved.ports[1]}.\n` +
      `Set KOOKR_PORT=${resolved.ports[0]} or KOOKR_PORT=${resolved.ports[1]} to choose.`,
    );
    return exit(EXIT_NO_SERVER);
  }
  if (resolved.kind === 'none' && resolved.restartWait && resolved.restartWait.outcome !== 'cleared') {
    return reportLostToRestart({ args, resolved, prompt, cwdAbs, env, out, err, exit, now });
  }
  if (resolved.kind === 'none') {
    if (args.json) {
      return exitJson({
        out,
        exit,
        exitCode: EXIT_NO_SERVER,
        ok: false,
        code: 'NO_SERVER',
        message: `no Kookr server reachable on :${resolved.ports.join(' or :')} after ${resolved.attempts} attempts`,
        details: { ports: resolved.ports, attempts: resolved.attempts },
      });
    }
    err.error(
      `kookr-spawn: no Kookr server reachable on :${resolved.ports.join(' or :')} after ${resolved.attempts} attempts.\n` +
      `If Kookr is restarting (pnpm prod:update is running), wait a few seconds and retry.\n` +
      `To start one:\n` +
      `  pnpm --dir <your-kookr-checkout> start       (production, port 4800)\n` +
      `  pnpm --dir <your-kookr-checkout> dev          (development, port 4801)`,
    );
    return exit(EXIT_NO_SERVER);
  }

  const baseUrl = resolved.baseUrl;
  const parentTaskId = resolveParentTaskId({ args, env });
  if (resolved.restartWait) {
    // #3928: the server came back during a planned restart; launch as usual
    // (same idempotency key: it is derived from the spawn's identity, not time).
    if (args.json) {
      out = withJsonDetails(out, { restartWait: resolved.restartWait });
    } else {
      err.error(
        `kookr spawn: Kookr is back after waiting ${formatAge(resolved.restartWait.waitedMs)} ` +
        `through a restart (${resolved.restartWait.reason}); launching.`,
      );
    }
  }

  // Effective idempotency key: an explicit --idempotency-key always wins.
  // Otherwise, if auto-idempotency is opted into (flag or env) and the caller
  // isn't deliberately keeping a duplicate (--dedupe=skip), derive a stable key
  // from the spawn's identity so a client-timeout retry replays instead of
  // stranding a duplicate.
  const autoIdempotency =
    args.autoIdempotency ?? isTruthyEnv(env.KOOKR_SPAWN_AUTO_IDEMPOTENCY);
  let effectiveIdempotencyKey = args.idempotencyKey;
  if (
    effectiveIdempotencyKey === null &&
    autoIdempotency &&
    args.dedupe !== 'skip'
  ) {
    effectiveIdempotencyKey = deriveAutoIdempotencyKey({
      prompt,
      cwd: cwdAbs,
      criteria: args.criteria,
      agent: args.agent,
      effort: args.effort,
      model: args.model,
      modelTier: args.modelTier,
      profile: args.profile,
      claudeAccount: args.claudeAccount,
      chrome: args.chrome,
      playbook: args.playbook,
      playbookScope: args.playbookScope ?? (args.playbook ? 'project' : null),
      playbookParams: args.playbookParams,
    });
  }

  // #3933: a queued launch always carries a key, so a restart between the
  // server starting it and recording that never starts it twice. The key is
  // derived from the spawn's inputs, so re-running the same command after a
  // timeout finds the entry already queued instead of adding a second one.
  // Under --dedupe=skip the caller asked for a deliberate duplicate, so each
  // run gets a fresh random key.
  if (args.queue && effectiveIdempotencyKey === null) {
    effectiveIdempotencyKey = args.dedupe === 'skip'
      ? `queue-${randomUUID()}`
      : deriveAutoIdempotencyKey({
          prompt,
          cwd: cwdAbs,
          criteria: args.criteria,
          agent: args.agent,
          effort: args.effort,
          model: args.model,
          modelTier: args.modelTier,
          profile: args.profile,
          claudeAccount: args.claudeAccount,
          chrome: args.chrome,
          playbook: args.playbook,
          playbookScope: args.playbookScope ?? (args.playbook ? 'project' : null),
          playbookParams: args.playbookParams,
        }).replace(/^auto-/, 'queue-');
  }

  if (args.playbook && effectiveIdempotencyKey === null) {
    const message = '--playbook requires --idempotency-key or --auto-idempotency so an ambiguous launch can be reconciled safely';
    if (args.json) {
      return exitJson({
        out,
        exit,
        exitCode: EXIT_USER_ERROR,
        ok: false,
        code: 'USER_ERROR',
        message,
        details: { subcommand: 'spawn' },
      });
    }
    err.error(`kookr-spawn: ${message}`);
    return exit(EXIT_USER_ERROR);
  }

  // #1768: --dry-run runs discovery + prompt resolution + read-only dedupe,
  // prints the would-be POST body, and exits without launching.
  if (args.dryRun) {
    const body = buildTaskPostBody({
      prompt,
      cwd: cwdAbs,
      agent: args.agent,
      effort: args.effort,
      model: args.model,
      modelTier: args.modelTier,
      profile: args.profile,
      claudeAccount: args.claudeAccount,
      chrome: args.chrome,
      criteria: args.criteria,
      disableDedup: args.dedupe === 'skip',
      metadataIntent: args.dedupe === 'skip' ? 'keep_as_duplicate' : null,
      parentTaskId,
      claimIssue: args.claimIssue,
      claimIssues: args.claimIssues,
      claimRepo: args.claimRepo,
      autoCloseOnSignal: args.autoCloseOnSignal,
      unattended: args.unattended,
      idempotencyKey: effectiveIdempotencyKey,
      playbook: args.playbook,
      playbookScope: args.playbookScope,
      playbookParams: args.playbookParams,
    });
    return renderDryRun({
      args,
      baseUrl,
      prompt,
      cwdAbs,
      // An empty or silent stdin on a playbook launch resolves to no prompt.
      promptSource: prompt === null ? null : resolvePromptSource(args, stdin),
      body,
      parentTaskId,
      out,
      err,
      exit,
      stdin,
    });
  }

  if (args.queue) {
    const body = buildTaskPostBody({
      prompt,
      cwd: cwdAbs,
      agent: args.agent,
      effort: args.effort,
      model: args.model,
      modelTier: args.modelTier,
      profile: args.profile,
      claudeAccount: args.claudeAccount,
      chrome: args.chrome,
      criteria: args.criteria,
      disableDedup: args.dedupe === 'skip',
      metadataIntent: args.dedupe === 'skip' ? 'keep_as_duplicate' : null,
      parentTaskId,
      claimIssue: args.claimIssue,
      claimIssues: args.claimIssues,
      claimRepo: args.claimRepo,
      autoCloseOnSignal: args.autoCloseOnSignal,
      unattended: args.unattended,
      idempotencyKey: effectiveIdempotencyKey,
      playbook: args.playbook,
      playbookScope: args.playbookScope,
      playbookParams: args.playbookParams,
    });
    return enqueueReadyLaunch({ args, baseUrl, body, out, err, exit });
  }

  let result;
  try {
    result = await postTaskWithReconcile({
      postArgs: {
        baseUrl,
        prompt,
        cwd: cwdAbs,
        agent: args.agent,
        effort: args.effort,
        model: args.model,
        modelTier: args.modelTier,
        profile: args.profile,
        claudeAccount: args.claudeAccount,
        chrome: args.chrome,
        criteria: args.criteria,
        disableDedup: args.dedupe === 'skip',
        metadataIntent: args.dedupe === 'skip' ? 'keep_as_duplicate' : null,
        parentTaskId,
        claimIssue: args.claimIssue,
        claimIssues: args.claimIssues,
        claimRepo: args.claimRepo,
        autoCloseOnSignal: args.autoCloseOnSignal,
        unattended: args.unattended,
        idempotencyKey: effectiveIdempotencyKey,
        playbook: args.playbook,
        playbookScope: args.playbookScope,
        playbookParams: args.playbookParams,
      },
      idempotencyKey: effectiveIdempotencyKey,
      sleep,
      // #1591: re-POST is safe under the same key, so reconcile the ambiguous
      // outcome instead of exiting and telling the operator to check the
      // dashboard. Announce each retry (skipped in --json mode, which reports a
      // single terminal envelope).
      onRetry: args.json
        ? undefined
        : ({ attempt, reason, delayMs }) => {
            err.error(
              `kookr-spawn: ambiguous launch outcome (${reason}); re-POSTing with ` +
              `idempotency key to reconcile (attempt ${attempt}/${RECONCILE_MAX_RETRIES}, ` +
              `retry in ${Math.ceil(delayMs / 1000)}s)…`,
            );
          },
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // #1573: a keyless client timeout / network error leaves the task's
    // existence ambiguous. A re-POST could duplicate, but a read-only probe
    // cannot — so reconcile from GET /api/tasks instead of bailing to the
    // dashboard. With a key in play, postTaskWithReconcile already retried the
    // safe re-POST, so a throw here is a genuine exhaustion — keep the bail.
    if (effectiveIdempotencyKey === null) {
      return renderNoKeyReconcile({
        args,
        baseUrl,
        prompt,
        cwd: cwdAbs,
        agentType: args.agent,
        ambiguityReason: msg,
        out,
        err,
        exit,
        sleep,
        now,
      });
    }
    if (args.json) {
      return exitJson({
        out,
        exit,
        exitCode: EXIT_SERVER_ERROR,
        ok: false,
        code: 'SERVER_ERROR',
        message: `request failed: ${msg}`,
        details: { baseUrl },
      });
    }
    err.error(`kookr-spawn: request failed: ${msg}`);
    err.error(`Check the dashboard at ${baseUrl} before re-running to avoid duplicate launches.`);
    return exit(EXIT_SERVER_ERROR);
  }

  if (result.kind === 'server_error') {
    // RFC PR 1b: claim held at launch — no task created. Exit 6 matches
    // `kookr issue claim` so batch re-selection loops can branch on one code.
    if (result.status === 409 && result.body?.code === 'issue_claim_held') {
      const owner = result.body.owner;
      const ownerLabel = owner?.taskId
        ? `task ${owner.taskId}${owner.ownerName ? ` (${owner.ownerName})` : ''}`
        : 'another live task';
      const msg = result.body.error
        ?? `Issue claim held by ${ownerLabel}`;
      if (args.json) {
        return exitJson({
          out,
          exit,
          exitCode: EXIT_WAIT_TIMEOUT,
          ok: false,
          code: 'ISSUE_CLAIM_HELD',
          message: msg,
          details: { status: 409, owner, baseUrl },
        });
      }
      err.error(`kookr-spawn: ${msg}`);
      err.error('Action: pick a different issue (or wait for the owner to finish).');
      return exit(EXIT_WAIT_TIMEOUT);
    }
    // #1573: a keyless 5xx is the other ambiguous shape — the task may have
    // been created before the failure. Reconcile via the read-only probe.
    // 429 backpressure, other 4xx, and known pre-creation 5xx refusals (e.g.
    // `data_directory_disk_critical`) are definitive (task NOT created), so
    // they skip the probe and surface directly as a refusal.
    if (
      effectiveIdempotencyKey === null &&
      isReconcilableStatus(result.status) &&
      !isDefiniteServerRefusal(result)
    ) {
      return renderNoKeyReconcile({
        args,
        baseUrl,
        prompt,
        cwd: cwdAbs,
        agentType: args.agent,
        ambiguityReason: formatServerErrorSummary(result),
        serverError: {
          status: result.status,
          code: extractServerErrorCode(result.body),
          message: result.message,
        },
        out,
        err,
        exit,
        sleep,
        now,
      });
    }
    if (args.json) {
      const serverCode = extractServerErrorCode(result.body);
      return exitJson({
        out,
        exit,
        exitCode: EXIT_SERVER_ERROR,
        ok: false,
        code: 'SERVER_ERROR',
        message: result.message,
        details: {
          status: result.status,
          ...(serverCode ? { serverCode } : {}),
          baseUrl,
          parentTaskId,
          // #1526 Phase C: pass the 429 backpressure body (code + capacity
          // ledger + limits) through so JSON consumers can render "why".
          ...(result.status === 429 && result.body && BACKPRESSURE_CODES.has(result.body.code)
            ? { backpressure: result.body }
            : {}),
        },
      });
    }
    reportServerError({ result, baseUrl, parentTaskId, err });
    return exit(EXIT_SERVER_ERROR);
  }

  if (result.kind === 'duplicate') {
    if (args.dedupe === 'skip') {
      if (args.json) {
        return exitJsonAfterWait({
          args,
          task: result.task,
          baseUrl,
          out,
          exit,
          sleep,
          now,
          message: 'Active task already exists for this prompt and cwd',
          details: taskDetails({ task: result.task, baseUrl }),
        });
      }
      out.log(formatDedup({ task: result.task, baseUrl }));
      return waitAndExit({ args, task: result.task, baseUrl, out, err, exit, sleep, now });
    }
    if (args.dedupe === 'block') {
      if (args.json) {
        return exitJson({
          out,
          exit,
          exitCode: EXIT_DUPLICATE_BLOCKED,
          ok: false,
          code: 'DUPLICATE_BLOCKED',
          message: 'Duplicate active prompt blocked by --dedupe=block',
          details: taskDetails({ task: result.task, baseUrl }),
        });
      }
      err.error(formatDuplicateWarning({ task: result.task }));
      err.error('kookr-spawn: duplicate active prompt blocked by --dedupe=block.');
      return exit(EXIT_DUPLICATE_BLOCKED);
    }
    if (args.json) {
      return exitJson({
        out,
        exit,
        exitCode: EXIT_DUPLICATE_BLOCKED,
        ok: false,
        code: 'DUPLICATE_BLOCKED',
        message: 'Duplicate active prompt blocked in JSON mode',
        details: taskDetails({ task: result.task, baseUrl }),
      });
    }
    const confirmed = await confirmDuplicateSpawn({
      task: result.task,
      prompt,
      stdin,
      out,
      err,
    });
    if (!confirmed) return exit(EXIT_DUPLICATE_BLOCKED);

    const duplicateIdempotencyKey = deriveConfirmedDuplicateIdempotencyKey(
      effectiveIdempotencyKey,
      result.task?.id,
    );
    try {
      result = await postTaskWithReconcile({
        postArgs: {
          baseUrl,
          prompt,
          cwd: cwdAbs,
          agent: args.agent,
          effort: args.effort,
          model: args.model,
          modelTier: args.modelTier,
          profile: args.profile,
          claudeAccount: args.claudeAccount,
          chrome: args.chrome,
          criteria: args.criteria,
          disableDedup: true,
          metadataIntent: 'keep_as_duplicate',
          parentTaskId,
          claimIssue: args.claimIssue,
          claimIssues: args.claimIssues,
          claimRepo: args.claimRepo,
          autoCloseOnSignal: args.autoCloseOnSignal,
          unattended: args.unattended,
          idempotencyKey: duplicateIdempotencyKey,
          playbook: args.playbook,
          playbookScope: args.playbookScope,
          playbookParams: args.playbookParams,
        },
        idempotencyKey: duplicateIdempotencyKey,
        sleep,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      err.error(`kookr-spawn: request failed: ${msg}`);
      err.error(`Check the dashboard at ${baseUrl} before re-running to avoid duplicate launches.`);
      return exit(EXIT_SERVER_ERROR);
    }
    if (result.kind === 'server_error') {
      reportServerError({ result, baseUrl, parentTaskId, err });
      return exit(EXIT_SERVER_ERROR);
    }
    if (result.kind === 'duplicate') {
      err.error('kookr-spawn: server still reported a duplicate after confirmation.');
      return exit(EXIT_SERVER_ERROR);
    }
  }

  if (args.json) {
    return exitJsonAfterWait({
      args,
      task: result.task,
      baseUrl,
      out,
      exit,
      sleep,
      now,
      message: result.task?.idempotentReplay
        ? 'Task already exists (idempotent replay)'
        : result.queued ? 'Task queued' : 'Task created',
      details: taskDetails({ task: result.task, baseUrl, queued: result.queued }),
    });
  }
  out.log(formatSuccess({ task: result.task, baseUrl, queued: result.queued }));
  return waitAndExit({ args, task: result.task, baseUrl, out, err, exit, sleep, now });
}

/**
 * #3928: no server came back while a planned-restart note was on disk — the
 * note went stale (failed deploy) or the caller's wait limit passed. Exit 3 as
 * before, say why, and leave one operator alert naming the launch that was lost
 * (not for --dry-run, which never launches anything).
 */
function reportLostToRestart({ args, resolved, prompt, cwdAbs, env, out, err, exit, now }) {
  const rw = resolved.restartWait;
  const ports = `:${resolved.ports.join(' or :')}`;
  const why = rw.outcome === 'stale'
    ? `a Kookr restart (${rw.reason}) started ${formatAge(rw.ageMs)} ago and has not come back — the deploy looks failed`
    : `Kookr is still restarting (${rw.reason} started ${formatAge(rw.ageMs)} ago) and spawn's wait limit passed after ${formatAge(rw.waitedMs)}`;
  const message = `no Kookr server reachable on ${ports}: ${why}; no task was created`;
  const alert = args.dryRun
    ? null
    : writeLostLaunchAlert({
        env,
        prompt,
        cwd: cwdAbs,
        claimIssue: args.claimIssue,
        claimIssues: args.claimIssues,
        claimRepo: args.claimRepo,
        restartWait: rw,
        ...(now ? { now: now() } : {}),
      });
  if (args.json) {
    return exitJson({
      out,
      exit,
      exitCode: EXIT_NO_SERVER,
      ok: false,
      code: 'NO_SERVER',
      message,
      details: {
        ports: resolved.ports,
        attempts: resolved.attempts,
        restartWait: rw,
        ...(alert ? { alert } : {}),
      },
    });
  }
  err.error(`kookr-spawn: ${message}.`);
  if (alert && 'path' in alert) {
    err.error(`kookr-spawn: operator alert ${alert.written ? 'written' : 'already present'}: ${alert.path}`);
  } else if (alert) {
    err.error(`kookr-spawn: could not write the operator alert (${alert.error}).`);
  }
  return exit(EXIT_NO_SERVER);
}

// ---------- entry guard (so tests can import without running) ----------

function isInvokedDirectly() {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return pathToFileURL(realpathSync(argv1)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isInvokedDirectly()) {
  if (!process.argv.includes('--json')) {
    console.error('[kookr] WARNING: `kookr-spawn` is deprecated; use `kookr spawn`.');
  }
  main().catch((e) => {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`kookr-spawn: ${msg}`);
    process.exit(1);
  });
}

export {
  ACCEPTED_AGENTS,
  CLI_VERSION,
  apiAuthHeaders,
  EXIT_DUPLICATE_BLOCKED,
  EXIT_NO_SERVER,
  EXIT_OK,
  EXIT_SERVER_ERROR,
  EXIT_USER_ERROR,
  EXIT_WAIT_TIMEOUT,
  HELP_TEXT,
  UsageError,
  buildTaskPostBody,
  classifyWaitState,
  deriveAutoIdempotencyKey,
  findActiveDuplicate,
  formatBackpressure429,
  formatDedup,
  formatDryRunPreview,
  formatSuccess,
  formatWaitOutcome,
  isTruthyEnv,
  main,
  parseArgs,
  parseMaxBytes,
  parsePortEnv,
  parseRetries,
  parseWaitTimeoutSeconds,
  postTask,
  postTaskWithReconcile,
  parseRetryAfterMs,
  reconcileDelayMs,
  reconcileViaTaskProbe,
  resolvePromptSource,
  shouldBlockDuplicate,
  taskMatchesSpawn,
  cwdEquivalent,
  formatReconcileRecovered,
  formatServerErrorSummary,
  isDefiniteServerRefusal,
  isReconcilableStatus,
  defaultProbeBudgetMs,
  parseRedeployWaitMs,
  parseRestartWaitSeconds,
  writeLostLaunchAlert,
  probeDeployStatus,
  probeDeployStatusAny,
  probeHealth,
  selectProbeWaitBudget,
  resolveBaseUrl,
  resolveCwd,
  resolveParentTaskId,
  resolvePrompt,
  waitForTaskReady,
  DEFAULT_REDEPLOY_WAIT_MS,
  DEPLOY_STATUS_TIMEOUT_MS,
  RECENT_RESTART_WINDOW_MS,
  PROBE_TIMEOUT_MS,
  RESTART_PROGRESS_LOG_INTERVAL_MS,
  RETRY_DELAY_MS,
};
