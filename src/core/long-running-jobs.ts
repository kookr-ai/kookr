/**
 * Long-running jobs under a task's session (issue #4237).
 *
 * A worker that starts a long GPU run (fine-tuning, evaluation) without
 * detaching it, then waits for it, is silent on every liveness channel. The
 * hungSuspect TTL reclaim and the 3h hung-task reaper used to close such a
 * task, and closing a task kills its whole process tree, so the run died with
 * it and the disposition ledger called the closure benign.
 *
 * This module is the pure part of the fix:
 *
 * - {@link selectSessionJobs} picks, from one process-table snapshot, the
 *   processes under a session that are the worker's own jobs, as opposed to
 *   the agent itself, its shells, or helpers it started with the session.
 * - {@link evaluateLongRunningJobHold} decides whether those jobs keep the
 *   task from being reclaimed: a job older than 10 minutes, or one holding
 *   the GPU, does, until the task has been silent for the hard cap.
 * - {@link toKilledProcesses} and {@link formatReclaimKillLine} report what a
 *   reclaim killed, with every command sanitized, because the text reaches
 *   the disposition ledger, `/api/health` and another agent's input.
 *
 * The process table and GPU process list are read by the adapter layer
 * (`adapters/process-tree.ts`); everything here is I/O-free.
 */

/** One process, as read from the host's process table. */
export interface ProcessInfo {
  pid: number;
  ppid: number;
  /** Short executable name (`/proc/<pid>/comm`), e.g. `python3`. */
  comm: string;
  /** Full command line, arguments joined by spaces. May be empty (kernel threads, zombies). */
  command: string;
  /** Wall-clock start time in ms since epoch, or `null` when unknown. */
  startedAtMs: number | null;
}

/** A process under a task's session that is the worker's own job, not the agent or its shell. */
export interface SessionJob {
  pid: number;
  /** Sanitized, truncated command line (see {@link sanitizeCommand}). */
  command: string;
  /** Age at snapshot time, in ms. */
  ageMs: number;
  /** True when the process appears in `nvidia-smi --query-compute-apps`. */
  holdsGpu: boolean;
}

/** A job a reclaim killed, as recorded in the disposition entry. */
export interface KilledProcess {
  pid: number;
  command: string;
  ageSeconds: number;
  holdsGpu: boolean;
}

/** A job younger than this does not hold off a reclaim (unless it holds the GPU). */
export const LONG_RUNNING_JOB_MIN_AGE_MS = 10 * 60_000;

/** Default hard cap on the hold, measured as all-channel silence: 12 hours. */
export const DEFAULT_LONG_RUNNING_JOB_CAP_MS = 12 * 60 * 60_000;

/**
 * Processes that started within this window of the session root are treated
 * as part of the agent (an MCP server, a wrapper process), not as a job the
 * worker launched. Without it, a helper as old as the agent would hold every
 * task for the full cap.
 */
export const SESSION_STARTUP_WINDOW_MS = 2 * 60_000;

/** Executables that only host or pace a job; their children are the job. */
const NON_JOB_COMMS = new Set([
  'bash', 'sh', 'dash', 'zsh', 'ksh', 'fish', 'tcsh', 'csh', 'ash', 'busybox',
  'sleep', 'timeout', 'taskset', 'nice', 'env', 'setsid', 'nohup', 'script',
]);

/*
 * Deny-list (issue #4243): long-lived processes a worker starts that are not
 * work it waits on — a pager or `tail -f`, a git or gh call (a hung `git push`,
 * `gh run watch`), a language server, an MCP server, a dev server, a `--watch`
 * process. Counted as jobs, they would hold a genuinely hung task for the
 * whole cap. Neither they nor anything under them is a job (a hung `git push`
 * waits in an `ssh` child), unless that process holds the GPU.
 */

/** Executables (`comm`) that are watchers or network clients, never a job. */
const SERVICE_COMMS = new Set(['tail', 'less', 'more', 'watch', 'git', 'gh']);

/** Runtimes whose first non-flag argument names the real program (`node …/vite`, `python -m uvicorn`). */
const INTERPRETER_RE = /^(?:node|nodejs|bunx|deno|npx|pnpx|uvx|pipx|python[0-9.]*|pypy[0-9.]*)$/;

/**
 * Language and MCP servers, matched on the program name or on the package
 * directory right under a `node_modules` (`…/node_modules/typescript-language-server/lib/cli.mjs`,
 * `npx @modelcontextprotocol/server-github`). Never on other directories:
 * a worktree named `kookr-issue-N-mcp-server-retry` holds real jobs.
 */
const LSP_NAME_RE = /language-?server|langserver|^(?:tsserver|pyright|pylsp|gopls|rust-analyzer|clangd|jdtls)$/;
/** MCP servers by command or package name: `n8n-mcp`, `mcp-remote`, `@upstash/context7-mcp`. */
const MCP_PACKAGE_RE = /(?:^|[-_])mcp(?:[-_]|$)|^@modelcontextprotocol$/;
/** MCP servers by script file name, stricter so `train_mcp.py` stays a job: `mcp_server.py`. */
const MCP_SCRIPT_RE = /^mcp$|mcp[-_]?server|server[-_]mcp/;
const SCRIPT_EXT_RE = /\.(?:c?m?js|ts|py)$/;

/** Programs that are a server whatever their arguments. */
const SERVER_PROGRAMS = new Set(['webpack-dev-server', 'nodemon', 'uvicorn', 'gunicorn', 'http.server', 'http-server', 'live-server']);

/** Package runners: `npm run dev` and `pnpm dev` name the same script. */
const PACKAGE_RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
/** Package runners and frameworks that start a dev server with one of {@link DEV_SERVER_SUBCOMMANDS}. */
const DEV_SERVER_CLIS = new Set([
  ...PACKAGE_RUNNERS, 'vite', 'next', 'nuxt', 'nuxi', 'astro', 'webpack', 'remix', 'gatsby', 'flask', 'manage',
]);
const DEV_SERVER_SUBCOMMANDS = new Set(['dev', 'develop', 'serve', 'start', 'preview', 'watch', 'runserver']);

/** `/usr/lib/node_modules/vite/bin/vite.js` → `vite`. */
function programName(token: string): string {
  return token.replace(/^.*\//, '').replace(SCRIPT_EXT_RE, '');
}

/** `mcp@latest` → `mcp`; a leading `@` (an npm scope) is kept. */
function stripVersion(name: string): string {
  return name.replace(/(.)@.*$/, '$1');
}

/**
 * The npm package a program token belongs to, as `[scope?, name]`: the
 * directory right under the last `node_modules`, or an `@scope/name` spec.
 * `/r/node_modules/@scope/pkg/dist/cli.js` → `['@scope', 'pkg']`. Empty
 * otherwise: other directories never count.
 */
function packageNames(token: string): string[] {
  const segments = token.split('/').filter(Boolean);
  const nm = segments.lastIndexOf('node_modules');
  const pkg = nm >= 0 ? segments.slice(nm + 1) : token.startsWith('@') ? segments : [];
  const names = pkg[0]?.startsWith('@') ? [pkg[0], pkg[1]] : [pkg[0]];
  return names.filter((n): n is string => !!n && n !== '.bin').map(stripVersion);
}

/** A language or MCP server, judged from its program token. */
function isLspOrMcpServer(token: string): boolean {
  const program = stripVersion(programName(token));
  const packages = packageNames(token);
  if ([program, ...packages].some((name) => LSP_NAME_RE.test(name))) return true;
  if (packages.some((name) => MCP_PACKAGE_RE.test(name))) return true;
  const isScript = SCRIPT_EXT_RE.test(token.replace(/^.*\//, ''));
  return (isScript ? MCP_SCRIPT_RE : MCP_PACKAGE_RE).test(program);
}

/** `npm exec <pkg>`, `pnpm dlx <pkg>`, `yarn dlx <pkg>`, `bun x <pkg>`: the package is the program. */
const PACKAGE_EXEC_SUBCOMMANDS = new Set(['exec', 'dlx', 'x']);

/**
 * CLIs whose `mcp` subcommand is an MCP server: `node open-artifacts.mjs mcp --harness …`.
 * Listed by name, because `pytest mcp` or `eval.py mcp` is a job.
 */
const MCP_SUBCOMMAND_CLIS = new Set(['open-artifacts']);

/**
 * True for a process on the deny-list above. Judged from `comm`, from a
 * `--watch` flag, and from the program token of the command line (past an
 * interpreter and its flags) plus its subcommand (after `run` for a package
 * runner). Other arguments are never matched, so a job reading `mcp.yaml` or
 * `--log tail.txt` still counts. A shell or pacing
 * helper ({@link NON_JOB_COMMS}) is never a service: its command line holds
 * a whole script, and its children are judged one by one.
 */
export function isNonJobService(proc: Pick<ProcessInfo, 'comm' | 'command'>): boolean {
  return nonJobServiceKind(proc) !== null;
}

/**
 * Which rule of {@link isNonJobService} matched. `tool-server` is a language or
 * MCP server, which only an editor or an agent starts; `other` is a watcher,
 * dev server or network client, which a real job may also start.
 */
function nonJobServiceKind(proc: Pick<ProcessInfo, 'comm' | 'command'>): 'tool-server' | 'other' | null {
  if (NON_JOB_COMMS.has(proc.comm)) return null;
  if (SERVICE_COMMS.has(proc.comm)) return 'other';
  const tokens = proc.command.split(/\s+/).filter(Boolean);
  if (tokens.some((t) => t === '--watch' || t.startsWith('--watch='))) return 'other';
  let i = 0;
  if (tokens.length > 0 && INTERPRETER_RE.test(programName(tokens[0]!))) {
    i = 1;
    while (i < tokens.length && tokens[i]!.startsWith('-')) {
      // `python -m uvicorn app:app`: the module after `-m` is the program.
      if (tokens[i] === '-m') { i += 1; break; }
      i += 1;
    }
  }
  const raw = tokens[i];
  if (!raw) return null;
  const program = programName(raw);
  if (SERVICE_COMMS.has(program) || SERVER_PROGRAMS.has(program)) return 'other';
  if (isLspOrMcpServer(raw)) return 'tool-server';
  if (MCP_SUBCOMMAND_CLIS.has(program) && tokens[i + 1] === 'mcp') return 'tool-server';
  if (!DEV_SERVER_CLIS.has(program)) return null;
  const positional = tokens.slice(i + 1).filter((t) => !t.startsWith('-'));
  if (PACKAGE_RUNNERS.has(program) && PACKAGE_EXEC_SUBCOMMANDS.has(positional[0] ?? '')) {
    return nonJobServiceKind({ comm: '', command: positional.slice(1).join(' ') });
  }
  const sub = PACKAGE_RUNNERS.has(program) && positional[0] === 'run' ? positional[1] : positional[0];
  // Bare `vite` (or `vite --port 3000`) is its dev server; `vite build` is a job.
  if (program === 'vite' && (sub === undefined || !['build', 'optimize'].includes(sub))) return 'other';
  if (sub === undefined) return null;
  return DEV_SERVER_SUBCOMMANDS.has(sub) || (program === 'flask' && sub === 'run') ? 'other' : null;
}

/** Longest command kept for one process. */
export const MAX_JOB_COMMAND_CHARS = 120;
/** Most jobs recorded for one task. */
export const MAX_REPORTED_JOBS = 8;

/**
 * Make a command line safe to store and to type into another agent: control
 * characters (newlines included, which would submit a prompt early) become
 * spaces, runs of whitespace collapse, and the result is truncated.
 */
export function sanitizeCommand(command: string, maxChars: number = MAX_JOB_COMMAND_CHARS): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = command.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1)}…`;
}

/**
 * Pick the worker's own jobs under the session rooted at `rootPid` (the dtach
 * master). Excluded: the root, its direct children (the agent), shells and
 * pacing helpers ({@link NON_JOB_COMMS}), services and watchers
 * ({@link isNonJobService}) with everything under them, and processes that started within
 * {@link SESSION_STARTUP_WINDOW_MS} of the root. A process holding the GPU is
 * always a job unless it is the root or the agent. A process with an unknown
 * start time is skipped, except when it holds the GPU (age then reads 0).
 *
 * Returns jobs oldest first, at most {@link MAX_REPORTED_JOBS}.
 */
/** Cap for silent non-GPU OS-job `stale_agent` alert suppression (2h). */
export const OS_JOB_ALERT_CAP_MS = 2 * 60 * 60_000;

/** Minimum age before a non-GPU OS job suppresses `stale_agent` alerts (2m). */
export const OS_JOB_ALERT_MIN_AGE_MS = 120_000;

export interface SessionJobSelection {
  jobs: SessionJob[];
  /** True when any descendant holds the GPU, computed before MAX_REPORTED_JOBS truncation. */
  hasGpuJob: boolean;
  /**
   * True when any non-service, non-shell descendant exists, computed before truncation.
   * A startup-time process that launched a language or MCP server is a helper, not a job.
   */
  hasNonServiceJob: boolean;
}

/**
 * Select worker jobs under `rootPid`, returning pre-truncation flags alongside
 * the top {@link MAX_REPORTED_JOBS} entries sorted oldest first.
 */
export function selectSessionJobsDetailed(
  rootPid: number,
  processes: readonly ProcessInfo[],
  opts: { nowMs: number; gpuPids?: ReadonlySet<number> },
): SessionJobSelection {
  const byPid = new Map<number, ProcessInfo>();
  const children = new Map<number, number[]>();
  for (const proc of processes) {
    byPid.set(proc.pid, proc);
    const list = children.get(proc.ppid);
    if (list) list.push(proc.pid);
    else children.set(proc.ppid, [proc.pid]);
  }
  const root = byPid.get(rootPid);
  if (!root) return { jobs: [], hasGpuJob: false, hasNonServiceJob: false };
  const rootStartedAt = root.startedAtMs;
  const gpuPids = opts.gpuPids ?? new Set<number>();

  const jobs: SessionJob[] = [];
  let hasGpuJob = false;
  let hasNonServiceJob = false;
  // Startup-time processes not yet known to be a job or a helper, and the parents of tool servers.
  const startupPids: number[] = [];
  const toolServerLaunchers = new Set<number>();
  const seen = new Set<number>([rootPid]);
  // `underService`: an ancestor is on the deny-list, so this process is part
  // of that service (a hung `git push`'s `ssh`, a dev server's bundler).
  const stack = (children.get(rootPid) ?? []).map((pid) => ({ pid, underService: false }));
  while (stack.length > 0) {
    const { pid, underService } = stack.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const proc = byPid.get(pid);
    const isAgent = !proc || proc.ppid === rootPid;
    const serviceKind = isAgent ? null : nonJobServiceKind(proc);
    const inService = underService || serviceKind !== null;
    if (serviceKind === 'tool-server') {
      for (let up = byPid.get(proc!.ppid); up && up.ppid !== rootPid && !toolServerLaunchers.has(up.pid); up = byPid.get(up.ppid)) {
        toolServerLaunchers.add(up.pid);
      }
    }
    for (const child of children.get(pid) ?? []) stack.push({ pid: child, underService: inService });

    if (isAgent) continue; // the agent itself
    const holdsGpu = gpuPids.has(pid);
    if (holdsGpu) hasGpuJob = true;
    const inStartupWindow = rootStartedAt !== null && proc.startedAtMs !== null
      && proc.startedAtMs - rootStartedAt < SESSION_STARTUP_WINDOW_MS;
    if (!inService && !NON_JOB_COMMS.has(proc.comm)) {
      if (inStartupWindow && !holdsGpu) startupPids.push(pid);
      else hasNonServiceJob = true;
    }
    if (!holdsGpu) {
      if (inService) continue;
      if (NON_JOB_COMMS.has(proc.comm)) continue;
      if (proc.startedAtMs === null) continue;
      if (inStartupWindow) continue;
    }
    const ageMs = proc.startedAtMs === null ? 0 : Math.max(0, opts.nowMs - proc.startedAtMs);
    jobs.push({
      pid,
      command: sanitizeCommand(proc.command || proc.comm),
      ageMs,
      holdsGpu,
    });
  }
  // Decided last: a helper is recognised by the tool server it launched, which is visited after it.
  // Without this, on a host where nvidia-smi cannot name processes, an agent's own
  // browser or MCP helper counted as a possible GPU job and hid a hung agent for 12 h.
  if (startupPids.some((pid) => !toolServerLaunchers.has(pid))) hasNonServiceJob = true;
  return {
    jobs: jobs.sort((a, b) => b.ageMs - a.ageMs).slice(0, MAX_REPORTED_JOBS),
    hasGpuJob,
    hasNonServiceJob,
  };
}

export function selectSessionJobs(
  rootPid: number,
  processes: readonly ProcessInfo[],
  opts: { nowMs: number; gpuPids?: ReadonlySet<number> },
): SessionJob[] {
  return selectSessionJobsDetailed(rootPid, processes, opts).jobs;
}

export type OsJobAlertHold =
  | {
      hold: true;
      reason: 'os_job_running' | 'unknown_gpu';
      job: SessionJob | null;
      capMs: number;
      capExpiresAt: number;
    }
  | { hold: false; reason: 'no_job' | 'cap_reached' };

/**
 * Decide whether an active OS job should suppress a `stale_agent` alert.
 * - Confirmed GPU jobs hold up to `gpuCapMs` (12h default).
 * - When `nvidia-smi` is `unavailable` or `unmappable` (WSL2 PID-1 blind spot)
 *   and a non-service descendant exists, hold up to `gpuCapMs` tagged
 *   `unknown_gpu` so contended or unmapped GPU queries never drop CUDA jobs.
 * - Non-GPU jobs at least `minAgeMs` (2m) old hold up to `nonGpuCapMs` (2h).
 * - `absent` (`ENOENT` on CPU-only Linux) stays on the 2h non-GPU cap.
 */
export function evaluateOsJobAlertHold(
  snapshot: {
    jobs: readonly SessionJob[];
    hasGpuJob: boolean;
    hasNonServiceJob: boolean;
    gpuQueryStatus: 'ok' | 'absent' | 'unmappable' | 'unavailable';
  } | undefined,
  opts: {
    nowMs: number;
    silentForMs: number;
    nonGpuCapMs?: number;
    gpuCapMs?: number;
    minAgeMs?: number;
  },
): OsJobAlertHold {
  if (!snapshot) return { hold: false, reason: 'no_job' };
  const nonGpuCapMs = opts.nonGpuCapMs ?? OS_JOB_ALERT_CAP_MS;
  const gpuCapMs = opts.gpuCapMs ?? DEFAULT_LONG_RUNNING_JOB_CAP_MS;
  const minAgeMs = opts.minAgeMs ?? OS_JOB_ALERT_MIN_AGE_MS;

  let reason: 'os_job_running' | 'unknown_gpu';
  let capMs: number;
  let job: SessionJob | null = null;

  if (snapshot.hasGpuJob) {
    reason = 'os_job_running';
    capMs = gpuCapMs;
    job = snapshot.jobs.find((j) => j.holdsGpu) ?? snapshot.jobs[0] ?? null;
  } else if (
    (snapshot.gpuQueryStatus === 'unavailable' || snapshot.gpuQueryStatus === 'unmappable') &&
    snapshot.hasNonServiceJob
  ) {
    reason = 'unknown_gpu';
    capMs = gpuCapMs;
    job = snapshot.jobs[0] ?? null;
  } else {
    const nonGpuJob = snapshot.jobs.find((j) => j.ageMs >= minAgeMs);
    if (!nonGpuJob) return { hold: false, reason: 'no_job' };
    reason = 'os_job_running';
    capMs = nonGpuCapMs;
    job = nonGpuJob;
  }

  if (opts.silentForMs >= capMs) return { hold: false, reason: 'cap_reached' };
  return {
    hold: true,
    reason,
    job,
    capMs,
    capExpiresAt: opts.nowMs + Math.max(0, capMs - opts.silentForMs),
  };
}

export type LongRunningJobHold =
  | { hold: true; job: SessionJob }
  | { hold: false; reason: 'no_long_running_job' | 'cap_reached' };

/**
 * Should a silent task be kept alive because it owns a live long-running job?
 * A job holds when it is at least {@link LONG_RUNNING_JOB_MIN_AGE_MS} old or
 * holds the GPU. The hold ends once the task has been silent for `capMs`.
 */
export function evaluateLongRunningJobHold(
  jobs: readonly SessionJob[] | undefined,
  opts: { silentForMs: number; capMs?: number; minAgeMs?: number },
): LongRunningJobHold {
  const minAgeMs = opts.minAgeMs ?? LONG_RUNNING_JOB_MIN_AGE_MS;
  const job = (jobs ?? []).find((j) => j.holdsGpu || j.ageMs >= minAgeMs);
  if (!job) return { hold: false, reason: 'no_long_running_job' };
  if (opts.silentForMs >= (opts.capMs ?? DEFAULT_LONG_RUNNING_JOB_CAP_MS)) {
    return { hold: false, reason: 'cap_reached' };
  }
  return { hold: true, job };
}

/** Convert snapshot jobs into the disposition-entry shape. */
export function toKilledProcesses(jobs: readonly SessionJob[]): KilledProcess[] {
  return jobs.slice(0, MAX_REPORTED_JOBS).map((job) => ({
    pid: job.pid,
    command: sanitizeCommand(job.command),
    ageSeconds: Math.round(job.ageMs / 1000),
    holdsGpu: job.holdsGpu,
  }));
}

function formatAge(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 120) return `${minutes}m`;
  return `${(minutes / 60).toFixed(1)}h`;
}

/** Longest line typed into a parent task. */
export const MAX_PARENT_LINE_CHARS = 600;

/**
 * The one line typed into the parent task after a reclaim killed jobs:
 * `[kookr] worker <name> was reclaimed after <N> min of silence; it killed: <cmd> (pid <p>, <age>)…`.
 * Single line, sanitized, bounded to {@link MAX_PARENT_LINE_CHARS}.
 */
export function formatReclaimKillLine(input: {
  workerName: string;
  silentForMs: number;
  killed: readonly KilledProcess[];
}): string {
  const name = sanitizeCommand(input.workerName, 80) || 'unnamed';
  const minutes = Math.round(input.silentForMs / 60_000);
  const items = input.killed.map((p) =>
    `${sanitizeCommand(p.command, 80)} (pid ${p.pid}, ${formatAge(p.ageSeconds)}${p.holdsGpu ? ', GPU' : ''})`);
  const line = `[kookr] worker ${name} was reclaimed after ${minutes} min of silence; it killed: ${items.join('; ')}`;
  return sanitizeCommand(line, MAX_PARENT_LINE_CHARS);
}

/** `HH:MM` in the server's local time zone, for a deadline in ms since epoch. */
export function formatClockTime(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * The one line typed into the parent task when the hungSuspect TTL reclaim
 * warns one of its workers (issue #4241):
 * `[kookr] worker <name> (<id8>) has been silent <N> min and will be closed at HH:MM. If it is
 * waiting on purpose: kookr keep-alive <id8> --for 30m --reason "<why>". It started: <jobs>.`
 * The jobs come last so a long list is what truncation cuts, never the command.
 */
export function formatReclaimWarningLine(input: {
  workerName: string;
  taskId: string;
  silentForMs: number;
  deadlineAtMs: number;
  jobs: readonly SessionJob[];
}): string {
  const name = sanitizeCommand(input.workerName, 80) || 'unnamed';
  const id8 = input.taskId.slice(0, 8);
  const minutes = Math.round(input.silentForMs / 60_000);
  const jobs = toKilledProcesses(input.jobs).map((p) =>
    `${sanitizeCommand(p.command, 80)} (pid ${p.pid}, ${formatAge(p.ageSeconds)}${p.holdsGpu ? ', GPU' : ''})`);
  const started = jobs.length > 0 ? ` It started: ${jobs.join('; ')}.` : ' It started no long-running process.';
  const line =
    `[kookr] worker ${name} (${id8}) has been silent ${minutes} min and will be closed at ` +
    `${formatClockTime(input.deadlineAtMs)}. If it is waiting on purpose: ` +
    `kookr keep-alive ${id8} --for 30m --reason "<why>".${started}`;
  return sanitizeCommand(line, MAX_PARENT_LINE_CHARS);
}
