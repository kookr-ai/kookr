/**
 * Stale `dtach -a` attach-client reaper (issue #1720, leak class 3).
 *
 * `LocalDtachBackend` spawns one persistent internal attach child per session
 * (`dtach -a <sock> -E`, see `local-dtach-stream.ts`) as a DIRECT child of the
 * Kookr node process — it is not detached via `setsid`. When Kookr restarts
 * without a graceful shutdown (crash, OOM-kill), that attach child is
 * reparented to init instead of dying with its parent, and — because it
 * (like the agent processes in `process-tree.ts`) does not react to the
 * closing pty — it can linger indefinitely. The 2026-07-30 follow-up audit
 * found ~12 such attach clients aged 1-8 days, each pointing at a socket
 * whose master (and often the whole dead server generation) was long gone.
 *
 * This is boot-only by design (see `server/session-reaper.ts`): a live
 * server's own attach children are exactly as many as its live sessions, so
 * there is nothing to sweep mid-run; the leak can only accumulate across
 * restarts.
 *
 * Detection is intentionally conservative and scoped: only `dtach -a`
 * processes whose command line references a socket path under THIS Kookr
 * instance's own socket directory (`/tmp/kookr-dtach/<uid>/port-<port>/`) are
 * even considered — a user's own unrelated terminal multiplexer session, or
 * another Kookr instance's port, is never touched. Of those, only ones whose
 * target socket file no longer exists on disk are reaped: a present socket
 * means either a live master (this attach is legitimately in use) or, at
 * worst, an attach racing a socket that is about to be removed by the
 * orphan-session sweep — leaving it alone here is the conservative choice.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { basename, sep } from 'node:path';
import { escalateKill, realProcessSignaler, type ProcessSignaler } from './process-signal-escalation.js';

export interface ProcessTableEntry {
  pid: number;
  /** Full command line, whitespace-joined (platform-appropriate best-effort tokenization). */
  command: string;
}

export interface StaleDtachAttacher {
  pid: number;
  sock: string;
}

function normalizeInstanceDirPrefix(instanceDir: string): string | null {
  if (!instanceDir) return null;
  return instanceDir.endsWith(sep) ? instanceDir : `${instanceDir}${sep}`;
}

function isDtachAttachBinary(execPath: string, dtachBinary?: string): boolean {
  const base = basename(execPath);
  if (base === 'dtach') return true;
  const customBase = dtachBinary?.trim() ? basename(dtachBinary.trim()) : '';
  return customBase !== '' && base === customBase;
}

/**
 * Extract the `<sock>` argument from a `dtach -a <sock> ...` command line,
 * enforcing positional argv (`basename(argv[0])` is `dtach` or the configured
 * binary, `argv[1] === '-a'`) and restricting `argv[2]` to `.sock` paths under
 * `dirPrefix` with no `..` traversal segment. Returns `null` otherwise.
 */
function extractInstanceSocketPath(
  command: string,
  dirPrefix: string,
  dtachBinary?: string,
): string | null {
  const argv = command.trim().split(/\s+/);
  if (argv.length < 3 || argv[1] !== '-a') return null;
  if (!isDtachAttachBinary(argv[0]!, dtachBinary)) return null;
  const sock = argv[2]!;
  if (!sock.startsWith(dirPrefix) || !sock.endsWith('.sock')) return null;
  const rel = sock.slice(dirPrefix.length);
  if (!rel || rel === '.sock' || rel.split(/[\\/]/).includes('..')) return null;
  return sock;
}

/**
 * Identify stale `dtach -a` attach-client processes scoped to `instanceDir`
 * whose target socket no longer exists. Pure: takes an already-collected
 * process table and an injected socket-existence check, performs no I/O
 * itself — see {@link reapStaleDtachAttachers} for the acting version.
 */
export function findStaleDtachAttachers(
  instanceDir: string,
  entries: ProcessTableEntry[],
  socketExists: (sock: string) => boolean,
  dtachBinary?: string,
): StaleDtachAttacher[] {
  const dirPrefix = normalizeInstanceDirPrefix(instanceDir);
  if (!dirPrefix) return [];
  const out: StaleDtachAttacher[] = [];
  for (const entry of entries) {
    const sock = extractInstanceSocketPath(entry.command, dirPrefix, dtachBinary);
    if (!sock) continue;
    if (socketExists(sock)) continue; // socket still present — a live attach, not stale.
    out.push({ pid: entry.pid, sock });
  }
  return out;
}

export interface ReapStaleDtachAttachersDeps {
  listProcesses: () => ProcessTableEntry[];
  socketExists: (sock: string) => boolean;
  signaler?: ProcessSignaler;
  graceMs?: number;
  sleep?: (ms: number) => Promise<void>;
  dtachBinary?: string;
}

/**
 * Find and TERM->grace->KILL every stale `dtach -a` attach client scoped to
 * `instanceDir`. Returns the list of processes that were reaped (empty when
 * none were found). Never throws for an individual signal failure — the
 * injected {@link ProcessSignaler} (default {@link realProcessSignaler})
 * swallows "already gone" errors, matching `process-tree.ts`'s convention.
 */
export async function reapStaleDtachAttachers(
  instanceDir: string,
  deps: ReapStaleDtachAttachersDeps,
): Promise<StaleDtachAttacher[]> {
  const entries = deps.listProcesses();
  const stale = findStaleDtachAttachers(instanceDir, entries, deps.socketExists, deps.dtachBinary);
  if (stale.length === 0) return stale;
  await escalateKill(
    stale.map((s) => s.pid),
    { graceMs: deps.graceMs, sleep: deps.sleep, signaler: deps.signaler ?? realProcessSignaler },
  );
  return stale;
}

function readProcCmdline(pid: number): string | null {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf-8');
    const command = raw.split('\0').filter(Boolean).join(' ');
    return command.length > 0 ? command : null;
  } catch {
    return null; // process exited between readdir and read, or unreadable — skip.
  }
}

function listLinuxProcesses(throwOnError: boolean): ProcessTableEntry[] {
  let names: string[];
  try {
    names = readdirSync('/proc');
  } catch (error) {
    if (throwOnError) throw error;
    return []; // no /proc — non-Linux or sandboxed.
  }
  const out: ProcessTableEntry[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const command = readProcCmdline(Number(name));
    if (command) out.push({ pid: Number(name), command });
  }
  return out;
}

function listDarwinProcesses(throwOnError: boolean): ProcessTableEntry[] {
  try {
    const raw = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf-8', timeout: 5_000 });
    const out: ProcessTableEntry[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const spaceIdx = trimmed.indexOf(' ');
      if (spaceIdx === -1) continue;
      const pid = Number(trimmed.slice(0, spaceIdx));
      const command = trimmed.slice(spaceIdx + 1).trim();
      if (!Number.isInteger(pid) || !command) continue;
      out.push({ pid, command });
    }
    return out;
  } catch (error) {
    if (throwOnError) throw error;
    return [];
  }
}

/**
 * List processes using `/proc` on Linux or `ps` on macOS. Diagnostics can opt
 * into enumeration errors to distinguish an unavailable table from an empty
 * one. Unreadable individual command lines are still skipped.
 */
export function listRealProcesses(options: { throwOnError?: boolean } = {}): ProcessTableEntry[] {
  const throwOnError = options.throwOnError ?? false;
  return process.platform === 'darwin' ? listDarwinProcesses(throwOnError) : listLinuxProcesses(throwOnError);
}
