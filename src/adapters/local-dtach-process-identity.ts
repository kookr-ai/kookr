/**
 * Process-identity helpers for LocalDtachBackend (pid/socket ownership).
 *
 * Pure-ish functions taking `dtachBinary` (and related params) rather than
 * class instance state. Split from local-dtach-backend.ts (kookr-ai/kookr#1465).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readlinkSync, readdirSync } from 'node:fs';
import type { DtachManifestEntry } from './dtach-manifest-store.js';

/**
 * Verify a manifest entry's pid is actually our dtach master, not a
 * recycled pid that happens to be alive. See {@link verifyMasterIdentity}:
 * the executable is dtach and argv is exactly `dtach -n <sock> …`.
 */
export function verifyEntryOwnership(entry: DtachManifestEntry, dtachBinary: string): boolean {
  const pid = entry.pid > 0 ? entry.pid : findDtachMasterPidSync(entry.sock, dtachBinary);
  return verifyMasterIdentity(pid, entry.sock, dtachBinary);
}

/**
 * Strict identity check for a dtach master `pid` + `sock`: the socket file
 * exists and {@link isDtachMasterProcess} holds. Returns false (not throw)
 * when the session cannot be verified.
 */
export function verifyMasterIdentity(pid: number, sock: string, dtachBinary: string): boolean {
  if (!existsSync(sock)) return false;
  return isDtachMasterProcess(pid, sock, dtachBinary);
}

/**
 * True when `argv` is exactly a dtach master for `sock`: `<dtach> -n <sock> …`.
 * `createSession` spawns the master with `-n` and the socket as argv[1..2],
 * so the position is fixed. An attach client (`dtach -a <sock>`) or any other
 * process that merely mentions the socket (an agent argument, a `grep`) is not
 * a master (kookr-ai/kookr#4352).
 */
export function isDtachMasterArgv(argv: readonly string[], sock: string, dtachBinary: string): boolean {
  if (argv.length < 3 || argv[1] !== '-n' || argv[2] !== sock) return false;
  return isDtachName(argv[0]!, dtachBinary);
}

/** Basename of a path, minus the ` (deleted)` suffix `/proc/<pid>/exe` shows once the binary was replaced. */
function exeBasename(path: string): string {
  return (path.replace(/ \(deleted\)$/, '').split('/').pop() ?? '');
}

function isDtachName(path: string, dtachBinary: string): boolean {
  const base = exeBasename(path);
  return base === 'dtach' || base === exeBasename(dtachBinary);
}

/**
 * Process-only identity check (no socket-file requirement): `pid` is alive,
 * its executable is dtach, and its argv is `dtach -n <sock> …` with the exact
 * socket path. `killSession` uses this directly so a live master whose socket
 * file was deleted is still reaped, while a recycled pid (or a `dtach -a`
 * attach client) is never signalled (kookr-ai/kookr#4352). Linux reads
 * `/proc/<pid>/exe` + `/proc/<pid>/cmdline`; macOS has no `/proc`, so the
 * `ps` command line stands in for both.
 */
export function isDtachMasterProcess(pid: number, sock: string, dtachBinary: string): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== 'linux') {
    try {
      const command = execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
        encoding: 'utf8',
        timeout: 5_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return isDtachMasterArgv(command.trim().split(/\s+/), sock, dtachBinary);
    } catch {
      return false;
    }
  }
  try {
    if (!isDtachName(readlinkSync(`/proc/${pid}/exe`), dtachBinary)) return false;
    const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf-8').split('\0');
    return isDtachMasterArgv(argv, sock, dtachBinary);
  } catch {
    // /proc unreadable or the process exited — treat as unverified.
    return false;
  }
}

/**
 * Best-effort resolution of the agent (claude/codex) pid hosted under a dtach
 * master via a `/proc` ppid scan. dtach forks the agent as its direct child
 * (in a new session), so the agent is the process whose PPid is the master.
 * Returns null off Linux or when no such child exists. Reported by
 * `reconnectTransport` so an operator can confirm the agent pid is unchanged.
 */
export function findAgentPidSync(masterPid: number): number | null {
  if (masterPid <= 0) return null;
  let names: string[];
  try {
    names = readdirSync('/proc');
  } catch {
    return null; // no /proc (non-Linux).
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${name}/stat`, 'utf-8');
    } catch {
      continue; // exited between readdir and read.
    }
    // `comm` (field 2) is paren-wrapped and may contain spaces/parens; PPid
    // is the field right after the final ')'.
    const rparen = stat.lastIndexOf(')');
    if (rparen < 0) continue;
    const ppid = Number(stat.slice(rparen + 2).split(' ')[1]);
    if (ppid === masterPid) return Number(name);
  }
  return null;
}

export async function findDtachMasterPid(sock: string, dtachBinary: string): Promise<number> {
  try {
    return findDtachMasterPidSync(sock, dtachBinary);
  } catch {
    return -1;
  }
}

/**
 * Resolve the dtach master pid for `sock` via a pure-Node `/proc` scan on
 * Linux and an argv-based `ps` query on macOS.
 *
 * The previous implementation shelled out to a per-pid bash loop over
 * `/proc/<pid>/cmdline` that piped `tr` into `grep`, spawning two
 * processes per pid. On a loaded host (hundreds of processes) that loop blew
 * past its 2 s timeout and returned -1, so the manifest pid was never
 * resolved — which made `killSession` a no-op and left the dtach master AND
 * its agent child resident. That unresolved-pid path was a primary driver of
 * the leak in kookr-ai/kookr#784. Reading the cmdline files directly is
 * allocation-light and spawns nothing, so it stays correct under load.
 *
 * Both the master (`dtach -n <sock> …`) and the read-side attach
 * (`dtach -a <sock> …`) carry the socket in their cmdline, so only a process
 * that passes {@link isDtachMasterProcess} (dtach executable, `-n`, exact
 * socket) is returned. There is no socket-substring fallback: a non-dtach or
 * `-a` process is never reported as the master (kookr-ai/kookr#4352).
 */
export function findDtachMasterPidSync(sock: string, dtachBinary: string): number {
  if (process.platform !== 'linux') return findDtachMasterPidWithPs(sock, dtachBinary);
  let names: string[];
  try {
    names = readdirSync('/proc');
  } catch {
    return -1; // defensive fallback; non-Linux uses findDtachMasterPidWithPs.
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let cmdline: string;
    try {
      cmdline = readFileSync(`/proc/${name}/cmdline`, 'utf-8');
    } catch {
      continue; // process exited between readdir and read, or unreadable
    }
    if (!cmdline.includes(sock)) continue;
    if (!isDtachMasterArgv(cmdline.split('\0'), sock, dtachBinary)) continue;
    const pid = Number(name);
    if (isDtachMasterProcess(pid, sock, dtachBinary)) return pid;
  }
  return -1;
}

/** Portable process lookup for macOS, which does not provide `/proc`. */
export function findDtachMasterPidWithPs(sock: string, dtachBinary: string): number {
  try {
    const output = execFileSync('ps', ['-axo', 'pid=,command='], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const line of output.split('\n')) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (!match || !match[2].includes(sock)) continue;
      if (!isDtachMasterArgv(match[2].trim().split(/\s+/), sock, dtachBinary)) continue;
      const pid = Number(match[1]);
      if (isDtachMasterProcess(pid, sock, dtachBinary)) return pid;
    }
    return -1;
  } catch {
    return -1;
  }
}
