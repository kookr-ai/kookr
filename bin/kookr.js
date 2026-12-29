#!/usr/bin/env node
// npx kookr entry point. Loads the compiled server so users don't have to
// know about dist/server/start.js. See docs/roadmap.md Phase 2.
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import { importMaybeTs } from './import-maybe-ts.js';

const HELP_TEXT = `kookr - local AI agent supervisor.

Usage:
  kookr                         Start the built Kookr server.
  kookr spawn [OPTIONS] [PROMPT...]    Create a task from the current shell.
  kookr open [taskId] [--json]  Open the running dashboard in your browser (deep-link to a task).
  kookr reply <taskId|name> "<text>" [--json]  Deliver a terminal reply to a task's live agent.
  kookr answer <taskId|name> --option <n> | --text "<text>" --prompt <id> [--json]  Answer a worker's menu question.
  kookr reopen <taskId> [--json]  Reopen a terminal task; reports whether it resumes its conversation.
  kookr account list|add|remove|default|test|switch  Named Claude accounts; move a task to another account.
  kookr interrupted status|ask|decide [--json]  Tasks a crash or reboot interrupted: show, ask about, or resume them.
  kookr wisdom-review start|status|digest [OPTIONS]  Monthly blind review of the wisdom store, and its weekly digest.
  kookr ask --question "<text>" --option "<label>" ... [--wait] [--json]  Ask the operator a multiple-choice question (Telegram).
  kookr supervise <taskRef...> [--goal <text>]... [--until <+Nh|HH:MM>] [--print-brief] [--json]  Attach a supervisor task to running tasks.
  kookr supervision status|end [id] [--json]  Show attached supervisions (health, next wake), or end one.
  kookr sentinel start|status|stop [OPTIONS]  Guard a long-lived lead task (P0: dry run, nothing acts).
  kookr peek <taskId|name> [--max-chars N] [--json]  Show a task's run-state and its FULL last assistant message.
  kookr stop|abort <taskId>... [--reason <text>]  Abort (terminate) running task(s).
  kookr keep-alive <taskId> --for <dur> --reason <text> [--json]  Keep a warned task from being closed (its parent or the operator).
  kookr not-complete <taskId> [--for <dur>] [--reason "<text>"] [--json]  Revert a completion signal and pause auto-close.
  kookr queue list|remove <id> [--json]  Show or edit the ready queue that \`kookr spawn --queue\` fills.
  kookr doctor [--json]         Run launch preflight checks (human table or JSON).
  kookr signal <kind> [OPTIONS]  Raise an agent → user signal for the current task.
  kookr issue <verb> [OPTIONS]   Claim/release/inspect issue ownership.
  kookr merge <PR> [--repo OWNER/NAME] [--preserve-branch | --delete-branch]  Review-gated squash-merge from any repo; deletes the head branch via the API.
  kookr check-verification <PR> [--repo OWNER/NAME] [--json]  Classify a PR head's CI checks from any repo (exit 0 green/none, 10 never-executed, 20 executed-red, 30 pending).
  kookr mutation-check --file PATH --line N --from OLD --to NEW (--vitest FILE... | -- CMD...)  Check that a test fails when one line changes, in a throwaway worktree, from any repo (killed / survived).
  kookr status [--json] [--require-ready] [--fail-on <critical|warning|info|none>]
                                                        Print a read-only server snapshot.
  kookr brief [--json]          What is waiting on you, across all projects (permission prompts, questions, reviews, train).
  kookr ops digest [--json] [--offline]  One-pager of top unattended failure signals (ready + health); --offline reads the last-good snapshot when HTTP is dark.
  kookr ops timers [--json]              List lifecycle-timer lastFiredAt and overdue flags (GET /api/diagnostics/timer-health).
  kookr github status [--json]   Print GitHub scanner liveness, backoff, and tracked-ref count.
  kookr opinion sweep --repo OWNER/NAME [--dry-run] [--json]  Turn the operator's replies on needs-operator-opinion items into follow-up tasks.
  kookr pr-watch tick|next|done|status|reset|enable|disable --repo OWNER/NAME  Review and merge a repo's PRs on a schedule, with a launch breaker.
  kookr logs <taskId> [OPTIONS]   Tail a task's recent hook-event activity.
  kookr containers ls|prune       List or clean up opencode worker containers.
  kookr command outcome [commandId] Inspect local/remote command outcomes as JSONL.
  kookr ralph <command> <taskId> [--json] Inspect or control a Ralph loop.
  kookr schedule <verb> [OPTIONS]  List/run/enable/disable schedules.
  kookr playbook list [--json]  List available playbooks (name · scope · description).
  kookr chain start|stop [OPTIONS]  Repeat a playbook as a chain of tasks for N iterations or H hours.
  kookr drain|resume [OPTIONS]  Control operator drain mode.
  kookr orchestration pause|resume|status [OPTIONS]  Pause/resume the autonomous fleet (SAFE MODE wrapper).
  kookr migrate --to <agent> [OPTIONS]  Continue interrupted tasks under a different agent.
  kookr maintenance prune [OPTIONS]   Prune aged completed-task data-dir artifacts.
  kookr maintenance backup [OPTIONS]  Create a crash-consistent data-dir backup tarball.
  kookr lesson status|drain|remember|yield  Durable lesson-write spool + yield metric.
  kookr idea show|add|vote|rm|list|path|doctor|stats  Simplification ideas, voted by the agents that hit them (#4250).
  kookr wisdom-distill collect|run [--dry-run]  Weekly wisdom distillation: source pool, gate, apply, report (#4316).
  kookr effort-split [OPTIONS]  Lucy vs kookr output share vs the 80/20 target (daily report).
  kookr emission plan|override|dedupe|metrics|defer|version  Issue filing budget, bounded override + dedupe.
  kookr value-density classify|admit|composition|decline  Refactor-class emission/spawn governor + composition (#1846).
  kookr queue-feeder plan|leaves [OPTIONS]  Auto-decompose product umbrellas into spawnable leaves when capacity idles (#1845).
  kookr reflect outcomes|ideas [OPTIONS]  Reflection Phase-1 telemetry: 24h outcome tally + ideasFiled resolver.
  kookr retro-verify status|drain|enqueue  CI-blind-merge debt + retro-verify drain.
  kookr pr-checklist scaffold|verify|doctor [OPTIONS]  Write or verify the PR checklist, or report gate fail-open rate.
  kookr context-pack --spec <f> --out <f>  Build a spawn-time context pack from a JSON spec.
  kookr signal-emit transition|liveness [OPTIONS]  Spool an operator signal for delivery.
  kookr push test <deviceId>    Send a relay push test.
  kookr completion bash|zsh     Print a shell completion script.

Options:
  -v, --version                 Print the installed Kookr version.
  -h, --help                    Show this help.

Use --json for one machine-readable output envelope with: spawn, stop, keep-alive, not-complete, queue, open, reply, answer, reopen, account, interrupted, wisdom-review, ask, supervise, supervision status, sentinel, peek, status, doctor,
signal, ralph, issue, schedule, playbook, chain, drain, resume, brief, ops digest, ops timers, github, opinion, pr-watch, logs, containers,
maintenance, lesson, idea, emission, queue-feeder, retro-verify, reflect, orchestration,
migrate, context-pack, pr-checklist, effort-split, value-density, and wisdom-distill.

Compatibility aliases:
  kookr-spawn, kookr-status, and kookr-ralph still work for now, but are deprecated.
`;

const DOCTOR_HELP_TEXT = `kookr doctor — run launch preflight checks.

Usage:
  kookr doctor
  kookr doctor --json
  kookr doctor --strict

Options:
  --json       Print one JSON report to stdout (machine-readable).
  --strict     Exit non-zero when any advisory WARN is present (default: only
               required FAIL checks fail the process).
  -h, --help   Show this help.

Without --json, prints a human-readable table of each check (status, summary,
recommended action) covering runtime tools, gh auth, kb, agent binaries,
and agent.grok-auth (advisory WARN when grok is on PATH; required FAIL when
KOOKR_GROK_BIN is set and launch-scoped auth is missing, invalid, or expired).
`;

async function main({
  argv = process.argv.slice(2),
  env = process.env,
  out = console,
  err = console,
  exit = process.exit,
} = {}) {
  const [command, ...rest] = argv;

  if (command === '-h' || command === '--help' || command === 'help') {
    out.log(HELP_TEXT);
    return exit(0);
  }

  if (command === '-v' || command === '--version') {
    out.log(readPackageVersion());
    return exit(0);
  }

  if (command === 'spawn') {
    const { main: runSpawnCli } = await import('./kookr-spawn.js');
    return runSpawnCli({ argv: rest, env, out, err, exit });
  }

  // On-demand dashboard open (issue #3102). Resolves the running instance and
  // opens (or prints) its dashboard URL — the terminal-first counterpart to the
  // server-start auto-open. Loads the src/cli module with a dist→src fallback.
  if (command === 'open') {
    await runOpenCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // Terminal reply to a task's live agent (issue #3103). Resolves the running
  // instance and the task's live agent from the snapshot, then delivers the
  // reply — the terminal-first counterpart to opening the dashboard just to
  // type a reply. Loads the src/cli module with a dist→src fallback.
  if (command === 'reply') {
    await runReplyCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // Answer a worker's multiple-choice question by option or text (RFC
  // attachable-task-supervisor P3a). `kookr reply` refuses menus; this is the checked way.
  if (command === 'answer') {
    await runAnswerCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // Reopen a terminal task (issue #3671): the CLI counterpart of the
  // dashboard's Reopen button, over POST /api/tasks/:id/reopen.
  if (command === 'reopen') {
    await runReopenCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // Named Claude Code accounts and account switching: registry verbs work on
  // ~/.kookr/claude-accounts.json directly; `switch` goes through
  // POST /api/tasks/:id/claude-account.
  if (command === 'account') {
    await runAccountCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // Tasks a crash or reboot interrupted (issue #4215): the batches the server
  // parked for the operator's resume decision, over /api/interrupted-tasks.
  if (command === 'interrupted') {
    await runInterruptedCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // The monthly wisdom review and its weekly digest (issue #4316, M4).
  if (command === 'wisdom-review') {
    await runWisdomReviewCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // Agent -> operator multiple-choice question over Telegram (RFC kookr-ask).
  if (command === 'ask') {
    await runAskCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // Attach a supervisor task to running tasks (RFC attachable-task-supervisor P1).
  if (command === 'supervise') {
    await runSuperviseCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // Server-built supervision status (RFC attachable-task-supervisor P2a).
  if (command === 'supervision') {
    await runSupervisionCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // Supervisor sentinel (RFC supervisor-sentinel, issue #4239, P0: dry run).
  if (command === 'sentinel') {
    return exit(await runTsCliModule('kookr-sentinel', 'runSentinelCli', rest, { env, out, err }));
  }

  // Read-only "what is this task doing, and what did it last say?" (false-idle
  // reflection). Prints a run-state derived from first-class signals (never the
  // updatedAt heartbeat) and the FULL last assistant message, so a supervisor
  // reads the agent's own words instead of hand-rolling curl + truncation.
  if (command === 'peek') {
    await runPeekCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  if (command === 'doctor') {
    await runDoctorCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  if (command === 'signal') {
    const { main: runSignalCli } = await import('./kookr-signal.js');
    return runSignalCli({ argv: rest, env, out, err, exit });
  }

  if (command === 'issue') {
    const { main: runIssueCli } = await import('./kookr-issue.js');
    return runIssueCli({ argv: rest, env, out, err, exit });
  }

  // Review-gated squash-merge wrapper (issue #3641). Runs scripts/kookr-merge.sh
  // from this checkout so any repository gets the same review gate, check
  // classification, and API branch deletion; the caller's cwd is kept, so
  // without --repo the PR is resolved from the current git remote.
  if (command === 'merge') {
    return exit(await runMergeCommand(rest, { env, err }));
  }

  // CI check classifier (issue #3643). Runs scripts/check-verification.mjs
  // from this install (a checkout or the npm package) with the caller's cwd, so a bare PR number resolves
  // against the caller's repository; its exit code is passed through as is.
  if (command === 'check-verification') {
    return exit(runCheckVerificationCommand(rest, { env, err }));
  }

  // Mutation check (issue #4137). Runs plugin/scripts/mutation-check.sh from
  // this checkout with the caller's cwd, so a reviewer in any repository
  // reaches it by one name; its exit codes are passed through as is.
  if (command === 'mutation-check') {
    return exit(await runMutationCheckCommand(rest, { env, err }));
  }

  if (command === 'status') {
    const { main: runStatusCli } = await import('./kookr-status.js');
    return runStatusCli({ argv: rest, env, out, exit });
  }

  // Ready queue (issue #3933): list or remove entries added by
  // `kookr spawn --queue`. Thin HTTP client against /api/ready-queue.
  if (command === 'queue') {
    const { runQueueCommand } = await import('./kookr-queue.js');
    return exit(await runQueueCommand(rest, { env, out, err }));
  }

  // Abort (terminate) running task(s) from the terminal (issue #3069). Thin
  // HTTP client against POST /api/tasks/abort — dispatches here rather than
  // booting a server. `abort` is an alias for the same verb.
  if (command === 'stop' || command === 'abort') {
    const { runStopCommand } = await import('./kookr-stop.js');
    return exit(await runStopCommand(rest, { env, out, err }));
  }

  // Keep a warned task from being closed (issue #4241). Thin HTTP client over
  // POST /api/tasks/:id/keep-alive; the caller's KOOKR_TASK_ID names it.
  if (command === 'keep-alive') {
    return exit(await runTsCliModule('kookr-keep-alive', 'runKeepAliveCli', rest, { env, out, err }));
  }

  // Revert a false completion signal and pause automated closes (RFC rfc-incomplete-task-signal).
  if (command === 'not-complete') {
    return exit(await runTsCliModule('kookr-not-complete', 'runNotCompleteCli', rest, { env, out, err }));
  }

  // Playbook chains (RFC rfc-playbook-chains): thin HTTP client over
  // POST /api/playbook-chains and POST /api/tasks/:id/chain/stop.
  if (command === 'chain') {
    const { runChainCommand } = await import('./kookr-chain.js');
    await runChainCommand(rest, { env, out, err });
    // Exit naturally (exitCode, not process.exit) so `--json` output piped to
    // another process is fully flushed — same reason as `playbook` below.
    process.exitCode = process.exitCode ?? 0;
    return;
  }

  // Operator inbox (issue #3931). Thin HTTP client against /api/operator/inbox.
  if (command === 'brief') {
    await runBriefCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // Ops digest one-pager (issue #2347). Thin HTTP client against
  // /api/ready + /api/health — dispatches here rather than booting a server.
  if (command === 'ops') {
    await runOpsCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // GitHub scanner status (issue #1947). Thin HTTP client against
  // /api/github/status — dispatches here rather than booting a server.
  if (command === 'github') {
    await runGithubCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // Opinion requests (issue #3920): act on the operator's replies.
  if (command === 'opinion') {
    await runOpinionCommand(rest, { out, err });
    return exit(process.exitCode ?? 0);
  }

  // PR Watch (issue #4336): the schedule probe `tick` exits 42 to launch a
  // review task, so the exit code must pass through unchanged.
  if (command === 'pr-watch') {
    await runPrWatchCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  if (command === 'ralph') {
    const { main: runRalphCli } = await import('./kookr-ralph.js');
    return runRalphCli({ argv: rest, env, out, err, exit });
  }

  // Schedule list/run/enable/disable (issue #1399). Thin HTTP client against
  // the running server's /api/schedules routes, so it dispatches here rather
  // than booting a server.
  if (command === 'schedule') {
    const { main: runScheduleCli } = await import('./kookr-schedule.js');
    return runScheduleCli({ argv: rest, env, out, err, exit });
  }

  // Read-only playbook catalog listing (issue #3126). Discovery reads the
  // local filesystem (project / user / plugin tiers) directly, so it dispatches
  // here rather than booting a server. Loads the compiled CLI with a dist→src
  // fallback so it works from an npm install and a source checkout alike.
  if (command === 'playbook') {
    await runPlaybookCommand(rest, { env, out, err });
    // Exit naturally (set exitCode, do not call process.exit) so a large
    // `--json` listing piped to a slow consumer is fully flushed first —
    // process.exit truncates buffered stdout mid-write, corrupting the
    // machine-readable envelope this command exists to produce.
    process.exitCode = process.exitCode ?? 0;
    return;
  }

  if (command === 'logs') {
    await runLogsCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  if (command === 'containers') {
    await runContainersCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  if (command === 'push') {
    return runPushCommand(rest, { env, out, err, exit });
  }

  if (command === 'completion') {
    const { runCompletionCli } = await loadCompletionModule();
    return runCompletionCli({ argv: rest, out, err, exit });
  }

  if (command === 'command' && rest[0] === 'outcome') {
    await runCommandOutcomeCommand(rest.slice(1));
    return exit(process.exitCode ?? 0);
  }

  // Operator drain / resume control (issue #659). Runs as a thin HTTP client
  // against the running server rather than booting one, so it dispatches here.
  if (command === 'drain' || command === 'resume') {
    // `--help` and unknown arguments are rejected inside runDrainCli before any
    // request, so `kookr drain --help` never cordons the node (issue #4358).
    const { runDrainCli } = await import('./kookr-drain.js');
    return exit(await runDrainCli(argv, { env, out }));
  }

  // Orchestration pause/resume/status (issue #2672). Thin HTTP client against
  // /api/orchestration/* — a named surface over SAFE MODE, dispatched here
  // rather than booting a server.
  if (command === 'orchestration') {
    await runOrchestrationCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // Cross-agent task migration (RFC: docs/rfc/rfc-cross-agent-task-migration.md).
  // Thin HTTP client against the running server's /api/tasks/migratable +
  // /api/tasks/migrate routes, so it dispatches here rather than booting a server.
  if (command === 'migrate') {
    const { main: runMigrateCli } = await import('./kookr-migrate.js');
    return runMigrateCli({ argv: rest, env, out, err, exit });
  }

  // Data-directory retention/compaction sweep (issue #706). Operates directly
  // on the on-disk data dir rather than booting a server, so it dispatches here.
  if (command === 'maintenance') {
    await runMaintenanceCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // Durable lesson-write spool (issue #1519). Disk + local `kb` only.
  if (command === 'lesson') {
    await runLessonCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // Idea store (issue #4250): agent-notebook in its own folder. Disk + local nb only.
  if (command === 'idea') {
    await runIdeaCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // Weekly wisdom distillation (issue #4316, slice M3). Disk + local kb/nb/wisdom.
  if (command === 'wisdom-distill') {
    await runWisdomDistillCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // Effort split vs 80/20 for the daily report (issue #1718). gh-only; no ledger.
  if (command === 'effort-split') {
    await runEffortSplitCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // Drain-coupled issue emission budget + mandatory dedupe (issue #1607).
  if (command === 'emission') {
    await runEmissionCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // Value-density governor: refactor-class cap + composition metrics (#1846).
  if (command === 'value-density') {
    await runValueDensityCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // Queue-feeder: auto-decompose product umbrellas into spawnable leaves when
  // idle capacity + empty queue is detected (issue #1845). Dry-run by default.
  if (command === 'queue-feeder') {
    await runQueueFeederCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // CI-blind-merge debt + retro-verify queue drain (issues #1689 / #1703).
  if (command === 'retro-verify') {
    await runRetroVerifyCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // Phase-1 instrumentation for the workflow-reflection loop (issue #1751):
  // 24h outcome tally + ideasFiled auto-resolver.
  if (command === 'reflect') {
    await runReflectCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  if (command === 'pr-checklist') {
    await runPrChecklistCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // Spawn-time context pack builder (issue #1385). Loads the compiled CLI with a
  // dist→src fallback so it works from an npm install and a source checkout
  // alike; the by-path bin/kookr-context-pack.js form keeps working too.
  if (command === 'context-pack') {
    await runContextPackCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  // Operator-signal emitter (issue #1716). Spools transition / liveness signals
  // into the delivery outbox for the in-server bridge to push outbound. Loads
  // the compiled CLI with a dist→src fallback; the by-path
  // bin/kookr-signal-emit.js form keeps working too.
  if (command === 'signal-emit') {
    await runSignalEmitCommand(rest, { env, out, err });
    return exit(process.exitCode ?? 0);
  }

  if (command !== undefined) {
    err.error(`[kookr] Unknown command: ${command}`);
    err.error('Run `kookr --help` for usage.');
    return exit(2);
  }

  return startServer({ err, exit });
}

function runMergeCommand(argv, { env = process.env, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const script = join(here, '..', 'scripts', 'kookr-merge.sh');
  if (!existsSync(script)) {
    // The npm package does not ship scripts/kookr-merge.sh, so this verb needs
    // a source checkout (the one `kookr` on PATH points at).
    err.error(`[kookr] merge wrapper not found at ${script}`);
    err.error('[kookr] `kookr merge` needs a Kookr source checkout; run it from that checkout\'s bin/kookr.');
    return 1;
  }
  // Async spawn with signal forwarding, not spawnSync: a signal aimed at this
  // node process alone must also stop the wrapper, or an orphaned wrapper could
  // still merge after the caller believed it was cancelled. Every caught signal
  // is sent on as SIGTERM: bash defers a SIGINT it receives while waiting on a
  // foreground command (`sleep`, `gh pr checks --watch`) and carries on unless
  // that command also died of SIGINT, whereas an untrapped SIGTERM ends it.
  return new Promise((resolve) => {
    const child = spawn('bash', [script, ...argv], { stdio: 'inherit', env });
    const forwarded = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const forward = () => {
      try { child.kill('SIGTERM'); } catch { /* child already gone */ }
    };
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      for (const signal of forwarded) process.off(signal, forward);
      resolve(code);
    };
    for (const signal of forwarded) process.on(signal, forward);
    child.on('error', (error) => {
      err.error(`[kookr] could not run the merge wrapper: ${error.message}`);
      finish(1);
    });
    // A wrapper killed by a signal exits 128+n, as a shell would report it.
    child.on('exit', (code, signal) => {
      finish(code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1));
    });
  });
}

function runCheckVerificationCommand(argv, { env = process.env, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const script = join(here, '..', 'scripts', 'check-verification.mjs');
  if (!existsSync(script)) {
    // package.json "files" ships this one script with the npm package (#4029), so it is missing
    // only from a broken install or a checkout that lost it.
    err.error(`[kookr] check classifier not found at ${script}`);
    err.error('[kookr] reinstall kookr, or run `kookr check-verification` from a Kookr source checkout\'s bin/kookr.');
    return 1;
  }
  // Read-only, so a plain synchronous run is enough: no signal forwarding.
  const result = spawnSync(process.execPath, [script, ...argv], { stdio: 'inherit', env });
  if (result.error) {
    err.error(`[kookr] could not run the check classifier: ${result.error.message}`);
    return 1;
  }
  return result.status ?? (result.signal ? 128 + (osConstants.signals[result.signal] ?? 0) : 1);
}

async function runMutationCheckCommand(argv, { env = process.env, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-mutation-check.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-mutation-check.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    // Exit 4 (setup), not 1: the script's exit 1 means "survived".
    err.error('[kookr] mutation-check module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    return 4;
  }
  const mod = await importMaybeTs(entry);
  return mod.runMutationCheckCli(argv, { env, err, kookrRoot: join(here, '..') });
}

async function startServer({ err = console, exit = process.exit } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const entry = join(here, '..', 'dist', 'server', 'start.js');

  if (!existsSync(entry)) {
    err.error('[kookr] Build output not found at ' + entry);
    err.error('[kookr] Run `pnpm build` (or `npm run build`) first.');
    return exit(1);
  }

  await import(entry);
}

function readPackageVersion() {
  const here = dirname(fileURLToPath(import.meta.url));
  const packageJsonPath = join(here, '..', 'package.json');
  const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
  if (typeof packageJson.version !== 'string' || packageJson.version.trim() === '') {
    throw new Error('package.json version is missing');
  }
  return packageJson.version;
}

async function runMaintenanceCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-maintenance.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-maintenance.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] maintenance module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runMaintenanceCli(argv, {
    env,
    out: { log: (...a) => out.log(...a), error: (...a) => err.error(...a) },
    loadServerEnv: true,
  });
}

async function runLessonCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-lesson.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-lesson.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] lesson module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runLessonCli(argv, { env, out, err });
}

async function runIdeaCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-idea.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-idea.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] idea module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runIdeaCli(argv, { env, out, err, nbBin: join(here, 'nb.js') });
}

async function runWisdomDistillCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-wisdom-distill.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-wisdom-distill.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] wisdom-distill module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runWisdomDistillCli(argv, {
    env, out, err, wisdomBin: join(here, 'wisdom.js'), nbBin: join(here, 'nb.js'),
  });
}

async function runEffortSplitCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-effort-split.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-effort-split.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] effort-split module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runEffortSplitCli(argv, { env, out, err });
}

async function runReflectCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-reflect.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-reflect.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] reflect module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runReflectCli(argv, { env, out, err });
}

async function runEmissionCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-emission.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-emission.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] emission module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runEmissionCli(argv, { env, out, err });
}

async function runValueDensityCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-value-density.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-value-density.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] value-density module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runValueDensityCli(argv, { env, out, err });
}

async function runQueueFeederCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-queue-feeder.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-queue-feeder.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] queue-feeder module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runQueueFeederCli(argv, { env, out, err });
}

async function runRetroVerifyCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-retro-verify.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-retro-verify.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] retro-verify module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runRetroVerifyCli(argv, { env, out, err });
}

async function runCommandOutcomeCommand(argv) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-command-outcome.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-command-outcome.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    console.error('[kookr] command-outcome module not found at ' + entry);
    console.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exit(1);
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runCommandOutcomeCli(argv);
}

async function runLogsCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-logs.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-logs.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] Logs module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exit(1);
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runLogsCli(argv, { env, out, err });
}

async function runContainersCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-containers.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-containers.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] Containers module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exit(1);
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runContainersCli(argv, { env, out, err });
}

async function runBriefCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-brief.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-brief.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] brief module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runBriefCli(argv, { env, out, err });
}

async function runOpsCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-ops-digest.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-ops-digest.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] ops module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runOpsDigestCli(argv, { env, out, err });
}

async function runPlaybookCommand(argv, { out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-playbook.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-playbook.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] playbook module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runPlaybookCli(argv, { out, err, cwd: process.cwd() });
}

async function runGithubCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-github.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-github.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] github module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runGithubCli(argv, { env, out, err });
}

async function runOpinionCommand(argv, { out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-opinion.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-opinion.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] opinion module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runOpinionCli(argv, { out, err, spawnBin: join(here, 'kookr-spawn.js') });
}

async function runPrWatchCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-pr-watch.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-pr-watch.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] pr-watch module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runPrWatchCli(argv, { env, out, err });
}

async function runOrchestrationCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-orchestration.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-orchestration.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] orchestration module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runOrchestrationCli(argv, { env, out, err });
}

async function runOpenCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-open.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-open.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] open module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runOpenCli(argv, { env, out, err });
}

async function runReplyCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-reply.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-reply.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] reply module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runReplyCli(argv, { env, out, err });
}

async function runAnswerCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-answer.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-answer.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] answer module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runAnswerCli(argv, { env, out, err });
}

async function runReopenCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-reopen.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-reopen.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] reopen module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runReopenCli(argv, { env, out, err });
}

async function runAccountCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-account.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-account.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] account module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runAccountCli(argv, { env, out, err });
}

async function runInterruptedCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-interrupted.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-interrupted.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] interrupted module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runInterruptedCli(argv, { env, out, err });
}

async function runWisdomReviewCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-wisdom-review.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-wisdom-review.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] wisdom-review module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runWisdomReviewCli(argv, { env, out, err });
}

async function runAskCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-ask.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-ask.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] ask module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runAskCli(argv, { env, out, err });
}

async function runSuperviseCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-supervise.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-supervise.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] supervise module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runSuperviseCli(argv, { env, out, err });
}

async function runSupervisionCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-supervision.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-supervision.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] supervision module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runSupervisionCli(argv, { env, out, err });
}

async function runTsCliModule(name, exportName, argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', `${name}.js`);
  const sourceEntry = join(here, '..', 'src', 'cli', `${name}.ts`);
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error(`[kookr] ${name} module not found at ${entry}`);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    return 1;
  }
  const mod = await importMaybeTs(entry);
  return mod[exportName](argv, { env, out, err });
}

async function runPeekCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-peek.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-peek.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] peek module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exitCode = 1;
    return;
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runPeekCli(argv, { env, out, err });
}

async function runContextPackCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-context-pack.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-context-pack.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] context-pack module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exit(1);
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runContextPackCli(argv, { env, out });
}

async function runSignalEmitCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-signal-emit.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-signal-emit.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] signal-emit module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exit(1);
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runSignalEmitCli(argv);
}

/**
 * What `kookr doctor` hands to the doctor module. Doctor loads the server's
 * `.env` itself, with the server's own loader, so the two cannot disagree; it
 * does so only for the real process environment, never an injected one.
 */
function doctorCliDeps({ env, out, cwd }) {
  return { env, out, cwd, loadServerEnv: env === process.env };
}

async function runDoctorCommand(argv, { env = process.env, out = console, err = console } = {}) {
  if (argv.includes('-h') || argv.includes('--help')) {
    out.log(DOCTOR_HELP_TEXT);
    process.exitCode = 0;
    return;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-doctor.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-doctor.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] Doctor module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exit(1);
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runDoctorCli(argv, doctorCliDeps({ env, out, cwd: process.cwd() }));
}

async function runPrChecklistCommand(argv, { env = process.env, out = console, err = console } = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-pr-checklist.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-pr-checklist.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    err.error('[kookr] PR checklist module not found at ' + entry);
    err.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exit(1);
  }
  const mod = await importMaybeTs(entry);
  process.exitCode = await mod.runPrChecklistCli(argv, { env, out, err, cwd: process.cwd() });
}

async function loadCompletionModule() {
  const here = dirname(fileURLToPath(import.meta.url));
  const distEntry = join(here, '..', 'dist', 'cli', 'kookr-completion.js');
  const sourceEntry = join(here, '..', 'src', 'cli', 'kookr-completion.ts');
  const entry = existsSync(distEntry) ? distEntry : sourceEntry;
  if (!existsSync(entry)) {
    console.error('[kookr] Completion module not found at ' + entry);
    console.error('[kookr] Run `pnpm build:server` (or `npm run build:server`) first.');
    process.exit(1);
  }
  return importMaybeTs(entry);
}

/** How long `kookr push test` waits for the relay before giving up. */
const PUSH_TEST_TIMEOUT_MS = 10_000;

async function runPushCommand(argv, { env, out, err, exit }) {
  if (argv[0] !== 'test' || !argv[1] || argv.length > 2) {
    err.error('Usage: kookr push test <deviceId>');
    return exit(2);
  }
  const relayUrl = env.KOOKR_RELAY_URL;
  if (!relayUrl) {
    err.error('KOOKR_RELAY_URL is required for `kookr push test <deviceId>`.');
    return exit(2);
  }
  let url;
  try {
    url = new URL('/relay/admin/push/test', relayUrl);
  } catch {
    // Without this the operator sees only "[kookr] Invalid URL", with no hint
    // of which setting is wrong.
    err.error(`KOOKR_RELAY_URL is not a valid URL: ${relayUrl}`);
    return exit(2);
  }
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(env.KOOKR_RELAY_ADMIN_TOKEN ? { authorization: `Bearer ${env.KOOKR_RELAY_ADMIN_TOKEN}` } : {}),
      },
      body: JSON.stringify({ deviceId: argv[1] }),
      signal: AbortSignal.timeout(PUSH_TEST_TIMEOUT_MS),
    });
  } catch (e) {
    // fetch() reports every network failure as "fetch failed"; the reason
    // (ECONNREFUSED, ENOTFOUND, ...) is on the cause.
    const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
    const reason = timedOut
      ? `no answer within ${PUSH_TEST_TIMEOUT_MS / 1000}s`
      : (e?.cause?.code ?? e?.cause?.message ?? (e instanceof Error ? e.message : String(e)));
    err.error(`Push test failed: could not reach the relay at ${url.origin} (${reason}).`);
    err.error('Check that the relay is running and that KOOKR_RELAY_URL points at it.');
    return exit(1);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    err.error(`Push test failed: HTTP ${res.status} ${JSON.stringify(body)}`);
    return exit(1);
  }
  out.log(`Push test ${body.result ?? 'unknown'} for ${argv[1]}`);
  if (body.statusCode) out.log(`statusCode=${body.statusCode}`);
  if (body.error) out.log(`error=${body.error}`);
  return exit(0);
}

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
  main().catch((e) => {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[kookr] ${msg}`);
    process.exit(1);
  });
}

export { HELP_TEXT, doctorCliDeps, main };
