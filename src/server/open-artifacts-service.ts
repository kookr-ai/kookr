import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { pluginUpdateCommands } from '../shared/contracts/plugin-version.js';
import {
  KOOKR_RESERVED_PORTS,
  OPEN_ARTIFACTS_MIN_NODE,
  OPEN_ARTIFACTS_NPM_PACKAGE,
  OPEN_ARTIFACTS_RECOMMENDED_PORT,
  OPEN_ARTIFACTS_SUPPORTED_HARNESSES,
  isOpenArtifactsHarnessId,
  openArtifactsManualCommandsForAction,
  openArtifactsManualCommandsForHarness,
  type OpenArtifactsActionRequest,
  type OpenArtifactsActionResult,
  type OpenArtifactsDaemonStatus,
  type OpenArtifactsHarnessId,
  type OpenArtifactsHarnessStatus,
  type OpenArtifactsPluginState,
  type OpenArtifactsStatus,
} from '../shared/contracts/open-artifacts.js';

const execFileAsync = promisify(execFile);

const EXEC_TIMEOUT_MS = 180_000;
const PROBE_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024;

export interface ExecResult {
  stdout: string;
  stderr: string;
}

export interface OpenArtifactsServiceDeps {
  exec?: (
    cmd: string,
    args: string[],
    opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
  ) => Promise<ExecResult>;
  homeDir?: string;
  nodeVersion?: string;
  env?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
  readText?: (path: string) => Promise<string>;
  copyDir?: (src: string, dest: string) => Promise<void>;
  renamePath?: (oldPath: string, newPath: string) => Promise<void>;
  makeTempDir?: (prefix: string) => Promise<string>;
  removePath?: (path: string) => Promise<void>;
}

export class OpenArtifactsBusyError extends Error {
  constructor() {
    super('Another Open Artifacts setup action is already running.');
    this.name = 'OpenArtifactsBusyError';
  }
}

export class OpenArtifactsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpenArtifactsValidationError';
  }
}

export class OpenArtifactsCommandError extends Error {
  readonly manualCommands: string[];
  constructor(message: string, manualCommands: string[]) {
    super(message);
    this.name = 'OpenArtifactsCommandError';
    this.manualCommands = manualCommands;
  }
}

const HARNESS_TITLES: Record<string, string> = {
  antigravity: 'Antigravity',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  grok: 'Grok Build',
  hermes: 'Hermes',
  opencode: 'OpenCode',
  copilot: 'GitHub Copilot',
  cursor: 'Cursor',
};

function defaultExec(
  cmd: string,
  args: string[],
  opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
): Promise<ExecResult> {
  return execFileAsync(cmd, args, {
    timeout: opts?.timeoutMs ?? EXEC_TIMEOUT_MS,
    maxBuffer: DEFAULT_MAX_BUFFER,
    env: opts?.env ?? process.env,
  }).then((res) => ({
    stdout: res.stdout.toString(),
    stderr: res.stderr.toString(),
  }));
}

/** Parse a semver-like string (`v24.11.1` or `22.18.0`) and check `>= 22.18.0`. */
export function isNodeVersionSupported(version: string, minVersion = OPEN_ARTIFACTS_MIN_NODE): boolean {
  const parse = (v: string): [number, number, number] | null => {
    const m = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(v.trim());
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
  };
  const current = parse(version);
  const minimum = parse(minVersion);
  if (!current || !minimum) return false;
  for (let i = 0; i < 3; i++) {
    if (current[i] > minimum[i]) return true;
    if (current[i] < minimum[i]) return false;
  }
  return true;
}

function normalizePluginState(raw: unknown): OpenArtifactsPluginState {
  if (raw === 'absent' || raw === 'current' || raw === 'outdated') return raw;
  return 'unknown';
}

function formatAppNote(rawNotes: unknown): string | null {
  if (!Array.isArray(rawNotes)) return null;
  const parts: string[] = [];
  for (const n of rawNotes) {
    if (!n || typeof n !== 'object') continue;
    const note = n as { code?: unknown; args?: Record<string, unknown> };
    if (note.code === 'opencode-needs-v2') {
      const ver = typeof note.args?.version === 'string' ? note.args.version : '1.x';
      parts.push(`OpenCode ${ver} detected — the native plugin requires OpenCode 2. Use the shared skill instead.`);
    } else if (note.code === 'cli-not-found') {
      const program = typeof note.args?.program === 'string' ? note.args.program : 'CLI';
      parts.push(`Config found, but ${program} CLI is not on PATH.`);
    } else if (note.code === 'disabled') {
      parts.push('Reported as disabled by Open Artifacts (verify in the harness if recently enabled).');
    }
  }
  return parts.length > 0 ? parts.join(' ') : null;
}

export interface ParsedAgentsList {
  version: string | null;
  nodeVersion: string | null;
  nodeOk: boolean | null;
  sharedSkillInstalled: boolean;
  sharedSkillVersion: string | null;
  harnesses: OpenArtifactsHarnessStatus[];
}

/** Parse the JSON output of `open-artifacts agents list --json`. */
export function parseAgentsListOutput(stdout: string): ParsedAgentsList | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const data = parsed as {
    version?: unknown;
    node?: { version?: unknown; ok?: unknown };
    apps?: unknown;
    skills?: unknown;
  };

  const version = typeof data.version === 'string' ? data.version : null;
  const nodeVersion = typeof data.node?.version === 'string' ? data.node.version : null;
  const nodeOk = typeof data.node?.ok === 'boolean' ? data.node.ok : null;

  let sharedSkillInstalled = false;
  let sharedSkillVersion: string | null = null;
  if (Array.isArray(data.skills)) {
    for (const s of data.skills) {
      if (!s || typeof s !== 'object') continue;
      const skill = s as { display?: unknown; path?: unknown; scope?: unknown; version?: unknown };
      const display = typeof skill.display === 'string' ? skill.display : '';
      const path = typeof skill.path === 'string' ? skill.path : '';
      if (
        skill.scope === 'global' &&
        (display.includes('.agents/skills') || path.includes('/.agents/skills/'))
      ) {
        sharedSkillInstalled = true;
        sharedSkillVersion = typeof skill.version === 'string' ? skill.version : null;
        break;
      }
    }
  }

  const harnesses: OpenArtifactsHarnessStatus[] = [];
  if (Array.isArray(data.apps)) {
    for (const rawApp of data.apps) {
      if (!rawApp || typeof rawApp !== 'object') continue;
      const app = rawApp as {
        id?: unknown;
        title?: unknown;
        app?: { found?: unknown; by?: unknown; cli?: unknown };
        plugin?: { state?: unknown; version?: unknown; path?: unknown };
        notes?: unknown;
      };
      if (typeof app.id !== 'string') continue;
      const detected = Boolean(app.app?.found);
      const appId = app.id;
      const isSupported = isOpenArtifactsHarnessId(appId);
      const note = formatAppNote(app.notes);
      // Include all Kookr-supported harnesses plus any other detected app so the
      // user sees honest compatibility guidance (e.g. OpenCode 1.x).
      if (!isSupported && !detected) continue;
      // Only show Kookr's supported harnesses when undetected if we want a clean
      // list; show detected unsupported harnesses too.
      const by = typeof app.app?.by === 'string' ? app.app.by : null;
      const canInstall =
        isSupported &&
        detected &&
        // Antigravity is legitimately detected by config dir; CLI-based
        // harnesses require `by === 'cli'` (or absent `by`) so we don't show
        // an Install button when the binary is not on PATH.
        (appId === 'antigravity' ? by === 'cli' || by === 'config' || by === null : by === 'cli' || by === null) &&
        !(note?.includes('not on PATH'));

      const pluginState = normalizePluginState(app.plugin?.state);
      harnesses.push({
        id: appId,
        title: typeof app.title === 'string' ? app.title : (HARNESS_TITLES[appId] ?? appId),
        detected,
        detectedBy: typeof app.app?.by === 'string' ? app.app.by : null,
        pluginState,
        installedVersion: typeof app.plugin?.version === 'string' ? app.plugin.version : null,
        pluginPath: typeof app.plugin?.path === 'string' ? app.plugin.path : null,
        installable: canInstall,
        manualCommands:
          appId === 'claude-code' && pluginState === 'outdated'
            ? pluginUpdateCommands('open-artifacts@open-artifacts', 'open-artifacts').cli
            : isOpenArtifactsHarnessId(appId)
              ? openArtifactsManualCommandsForHarness(appId)
              : [],
        note,
      });
    }
  }

  return {
    version,
    nodeVersion,
    nodeOk,
    sharedSkillInstalled,
    sharedSkillVersion,
    harnesses,
  };
}

/** Parse the JSON output of `open-artifacts daemon status`. */
export function parseDaemonStatusOutput(
  stdout: string,
  configuredPort: number | null,
): OpenArtifactsDaemonStatus {
  const empty: OpenArtifactsDaemonStatus = {
    running: false,
    url: null,
    port: null,
    version: null,
    portConflictWithKookr: configuredPort !== null && KOOKR_RESERVED_PORTS.includes(configuredPort),
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return empty;
  }
  if (!parsed || typeof parsed !== 'object') return empty;
  const data = parsed as {
    running?: unknown;
    url?: unknown;
    port?: unknown;
    version?: unknown;
  };
  const running = Boolean(data.running);
  const port = typeof data.port === 'number' && Number.isFinite(data.port) ? data.port : null;
  const rawUrl = typeof data.url === 'string' ? data.url.trim() : '';
  const url = /^https?:\/\//i.test(rawUrl) ? rawUrl : null;
  const version = typeof data.version === 'string' ? data.version : null;
  const conflict =
    (port !== null && KOOKR_RESERVED_PORTS.includes(port)) ||
    (configuredPort !== null && KOOKR_RESERVED_PORTS.includes(configuredPort));
  return { running, url, port, version, portConflictWithKookr: conflict };
}

function errorText(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { stderr?: unknown; stdout?: unknown; message?: unknown };
    const stderr = typeof e.stderr === 'string' ? e.stderr.trim() : '';
    const stdout = typeof e.stdout === 'string' ? e.stdout.trim() : '';
    if (stderr) return stderr;
    if (stdout) return stdout;
    if (typeof e.message === 'string') return e.message;
  }
  return String(err);
}

function isAgentAccessBlockedMessage(text: string): boolean {
  return (
    text.includes('Full access') ||
    text.includes('runs inside an agent session') ||
    text.includes('agentAccess')
  );
}

function parseCliVersion(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const m = /\b(\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?)\b/.exec(trimmed);
  return m ? m[1] : trimmed;
}

/** Validate an untrusted action payload from HTTP. */
export function parseOpenArtifactsActionRequest(body: unknown): OpenArtifactsActionRequest {
  if (!body || typeof body !== 'object') {
    throw new OpenArtifactsValidationError('Request body must be a JSON object.');
  }
  const b = body as { action?: unknown; harness?: unknown; port?: unknown };
  switch (b.action) {
    case 'install-cli':
      return { action: 'install-cli' };
    case 'install-shared-skill':
      return { action: 'install-shared-skill' };
    case 'start-daemon':
      return { action: 'start-daemon' };
    case 'restart-daemon':
      return { action: 'restart-daemon' };
    case 'install-harness': {
      if (!isOpenArtifactsHarnessId(b.harness)) {
        throw new OpenArtifactsValidationError(
          `Unsupported harness "${String(b.harness ?? '')}". Supported: ${OPEN_ARTIFACTS_SUPPORTED_HARNESSES.join(', ')}.`,
        );
      }
      return { action: 'install-harness', harness: b.harness };
    }
    case 'configure-port': {
      const port = b.port === undefined ? OPEN_ARTIFACTS_RECOMMENDED_PORT : b.port;
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535) {
        throw new OpenArtifactsValidationError('Port must be an integer between 1024 and 65535.');
      }
      if (KOOKR_RESERVED_PORTS.includes(port)) {
        throw new OpenArtifactsValidationError(
          `Port ${port} is reserved by Kookr. Choose another port such as ${OPEN_ARTIFACTS_RECOMMENDED_PORT}.`,
        );
      }
      return { action: 'configure-port', port };
    }
    default:
      throw new OpenArtifactsValidationError(`Unknown action "${String(b.action ?? '')}".`);
  }
}

export class OpenArtifactsService {
  private readonly execFn: NonNullable<OpenArtifactsServiceDeps['exec']>;
  private readonly homeDir: string;
  private readonly nodeVersion: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly exists: (path: string) => boolean;
  private readonly readText: (path: string) => Promise<string>;
  private readonly copyDir: (src: string, dest: string) => Promise<void>;
  private readonly renamePath: (oldPath: string, newPath: string) => Promise<void>;
  private readonly makeTempDir: (prefix: string) => Promise<string>;
  private readonly removePath: (path: string) => Promise<void>;
  private busy = false;

  constructor(deps: OpenArtifactsServiceDeps = {}) {
    this.execFn = deps.exec ?? defaultExec;
    this.homeDir = deps.homeDir ?? homedir();
    this.nodeVersion = deps.nodeVersion ?? process.versions.node;
    this.env = deps.env ?? process.env;
    this.exists = deps.exists ?? existsSync;
    this.readText = deps.readText ?? ((p) => readFile(p, 'utf8'));
    this.copyDir = deps.copyDir ?? ((src, dest) => cp(src, dest, { recursive: true }));
    this.renamePath = deps.renamePath ?? ((from, to) => rename(from, to));
    this.makeTempDir = deps.makeTempDir ?? ((prefix) => mkdtemp(join(tmpdir(), prefix)));
    this.removePath = deps.removePath ?? ((p) => rm(p, { recursive: true, force: true }));
  }

  /** Build subprocess env without parent GIT_DIR/GIT_WORK_TREE leakage, preserving agent-identity markers honestly. */
  private subprocessEnv(): NodeJS.ProcessEnv {
    return {
      ...this.env,
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
    };
  }

  private async readConfiguredPort(): Promise<number | null> {
    const settingsPath = join(this.homeDir, '.agents', 'open-artifacts', 'settings.json');
    if (!this.exists(settingsPath)) return null;
    try {
      const parsed = JSON.parse(await this.readText(settingsPath)) as { serverPort?: unknown };
      return typeof parsed.serverPort === 'number' && Number.isInteger(parsed.serverPort)
        ? parsed.serverPort
        : null;
    } catch {
      return null;
    }
  }

  private async probeBinary(cmd: string, args: string[] = ['--version']): Promise<string | null> {
    try {
      const { stdout } = await this.execFn(cmd, args, {
        timeoutMs: PROBE_TIMEOUT_MS,
        env: this.subprocessEnv(),
      });
      return stdout.trim() || 'ok';
    } catch {
      return null;
    }
  }

  private async resolveCliPath(): Promise<string | null> {
    try {
      const { stdout } = await this.execFn('which', ['open-artifacts'], {
        timeoutMs: PROBE_TIMEOUT_MS,
        env: this.subprocessEnv(),
      });
      const line = stdout.trim().split('\n')[0]?.trim();
      return line || null;
    } catch {
      return null;
    }
  }

  /** Fallback harness detection when the `open-artifacts` CLI is not installed yet. */
  private async detectHarnessesWithoutCli(): Promise<OpenArtifactsHarnessStatus[]> {
    const results: OpenArtifactsHarnessStatus[] = [];

    const checkCli = async (
      id: OpenArtifactsHarnessId,
      bin: string,
      pluginPath: string,
      extraConfigPath?: string,
    ): Promise<OpenArtifactsHarnessStatus> => {
      const binOut = await this.probeBinary(bin, ['--version']);
      const configFound = extraConfigPath ? this.exists(extraConfigPath) : false;
      const detected = binOut !== null || configFound;
      const pluginExists = this.exists(pluginPath);
      return {
        id,
        title: HARNESS_TITLES[id] ?? id,
        detected,
        detectedBy: binOut !== null ? 'cli' : configFound ? 'config' : null,
        pluginState: pluginExists ? 'unknown' : 'absent',
        installedVersion: null,
        pluginPath: pluginExists ? pluginPath : null,
        installable: detected && binOut !== null,
        manualCommands: openArtifactsManualCommandsForHarness(id),
        note: null,
      };
    };

    const [agy, claude, codex, grok, hermes] = await Promise.all([
      checkCli(
        'antigravity',
        'agy',
        join(this.homeDir, '.gemini', 'config', 'plugins', 'open-artifacts'),
        join(this.homeDir, '.gemini', 'config'),
      ),
      checkCli(
        'claude-code',
        'claude',
        join(this.homeDir, '.claude', 'plugins', 'cache', 'open-artifacts', 'open-artifacts'),
      ),
      checkCli(
        'codex',
        'codex',
        join(this.homeDir, '.codex', 'plugins', 'cache', 'open-artifacts', 'open-artifacts'),
      ),
      checkCli(
        'grok',
        'grok',
        join(this.homeDir, '.grok', 'installed-plugins'),
      ),
      checkCli(
        'hermes',
        'hermes',
        join(this.homeDir, '.hermes', 'plugins', 'open-artifacts'),
      ),
    ]);

    results.push(agy, claude, codex, grok, hermes);
    return results;
  }

  /** Detect Open Artifacts CLI, daemon, port conflicts, shared skill, and harness plugins. */
  async detectStatus(): Promise<OpenArtifactsStatus> {
    const configuredPort = await this.readConfiguredPort();
    const versionOut = await this.probeBinary('open-artifacts', ['--version']);
    const cliInstalled = versionOut !== null;
    const cliVersion = versionOut ? parseCliVersion(versionOut) : null;
    const cliPath = cliInstalled ? await this.resolveCliPath() : null;

    let nodeVersion = this.nodeVersion;
    let nodeOk = isNodeVersionSupported(nodeVersion);
    let sharedSkillInstalled = this.exists(
      join(this.homeDir, '.agents', 'skills', 'open-artifacts'),
    );
    let sharedSkillVersion: string | null = null;
    let harnesses: OpenArtifactsHarnessStatus[] = [];
    let daemon: OpenArtifactsDaemonStatus = {
      running: false,
      url: null,
      port: null,
      version: null,
      portConflictWithKookr: configuredPort !== null && KOOKR_RESERVED_PORTS.includes(configuredPort),
    };

    if (cliInstalled) {
      const [agentsRes, daemonRes] = await Promise.all([
        this.execFn('open-artifacts', ['agents', 'list', '--json'], {
          timeoutMs: PROBE_TIMEOUT_MS,
          env: this.subprocessEnv(),
        }).catch(() => null),
        this.execFn('open-artifacts', ['daemon', 'status'], {
          timeoutMs: PROBE_TIMEOUT_MS,
          env: this.subprocessEnv(),
        }).catch(() => null),
      ]);

      if (agentsRes) {
        const parsed = parseAgentsListOutput(agentsRes.stdout);
        if (parsed) {
          if (parsed.nodeVersion) nodeVersion = parsed.nodeVersion;
          if (parsed.nodeOk !== null) nodeOk = parsed.nodeOk;
          sharedSkillInstalled = parsed.sharedSkillInstalled;
          sharedSkillVersion = parsed.sharedSkillVersion;
          harnesses = parsed.harnesses;
        }
      }
      if (daemonRes) {
        daemon = parseDaemonStatusOutput(daemonRes.stdout, configuredPort);
      }
    }

    if (harnesses.length === 0) {
      harnesses = await this.detectHarnessesWithoutCli();
    }

    const detectedInstallable = harnesses.filter((h) => h.detected && h.installable);
    const installedCount = detectedInstallable.filter(
      (h) => h.pluginState === 'current' || h.pluginState === 'outdated',
    ).length;

    return {
      nodeVersion,
      nodeOk,
      cliInstalled,
      cliVersion,
      cliPath,
      sharedSkillInstalled,
      sharedSkillVersion,
      configuredPort,
      daemon,
      harnesses,
      summary: {
        installedCount,
        totalDetectedInstallable: detectedInstallable.length,
        ready:
          cliInstalled &&
          nodeOk &&
          !daemon.portConflictWithKookr &&
          (installedCount > 0 || sharedSkillInstalled),
      },
      manualCliCommand: `npm install -g ${OPEN_ARTIFACTS_NPM_PACKAGE}`,
      recommendedPortCommand: `open-artifacts config set serverPort ${OPEN_ARTIFACTS_RECOMMENDED_PORT} && open-artifacts daemon restart`,
      checkedAt: new Date().toISOString(),
    };
  }

  /** Execute one allow-listed setup action with a single-flight lock. */
  async runAction(req: OpenArtifactsActionRequest): Promise<OpenArtifactsActionResult> {
    if (this.busy) {
      throw new OpenArtifactsBusyError();
    }
    this.busy = true;
    const env = this.subprocessEnv();
    let manualCommands = openArtifactsManualCommandsForAction(req);

    try {
      switch (req.action) {
        case 'install-cli': {
          await this.execFn('npm', ['install', '-g', OPEN_ARTIFACTS_NPM_PACKAGE], { env });
          const openArtifacts = await this.detectStatus();
          return {
            status: 'ok',
            action: req.action,
            message: openArtifacts.cliVersion
              ? `Installed Open Artifacts CLI v${openArtifacts.cliVersion}.`
              : 'Installed Open Artifacts CLI.',
            openArtifacts,
          };
        }

        case 'install-harness': {
          const pluginState = (status: OpenArtifactsStatus) => status.harnesses.find((h) => h.id === req.harness)?.pluginState;
          const updating = pluginState(await this.detectStatus()) === 'outdated';
          if (updating && req.harness === 'claude-code') {
            // `claude plugin install` leaves an installed plugin at its old version.
            manualCommands = pluginUpdateCommands('open-artifacts@open-artifacts', 'open-artifacts').cli;
            await this.execFn('claude', ['plugin', 'marketplace', 'update', 'open-artifacts'], { env });
            await this.execFn('claude', ['plugin', 'update', 'open-artifacts@open-artifacts'], { env });
          } else {
            await this.installHarness(req.harness, env);
          }
          const openArtifacts = await this.detectStatus();
          const title = HARNESS_TITLES[req.harness] ?? req.harness;
          const afterState = pluginState(openArtifacts);
          if (afterState === 'outdated') {
            return {
              status: 'warn',
              action: req.action,
              message: `The Open Artifacts plugin for ${title} is still an older version. Try again, or update it from ${title}.`,
              manualCommands,
              openArtifacts,
            };
          }
          if (updating && afterState !== 'current') {
            return {
              status: 'warn',
              action: req.action,
              message: `Could not verify whether the Open Artifacts plugin for ${title} updated. Check manually.`,
              manualCommands,
              openArtifacts,
            };
          }
          return {
            status: 'ok',
            action: req.action,
            message: `${updating ? 'Updated' : 'Installed'} Open Artifacts plugin for ${title}.`,
            openArtifacts,
          };
        }

        case 'install-shared-skill': {
          await this.installSharedSkill(env);
          const openArtifacts = await this.detectStatus();
          return {
            status: 'ok',
            action: req.action,
            message: 'Installed shared Open Artifacts skill to ~/.agents/skills/open-artifacts.',
            openArtifacts,
          };
        }

        case 'configure-port': {
          const port = req.port ?? OPEN_ARTIFACTS_RECOMMENDED_PORT;
          try {
            await this.execFn('open-artifacts', ['config', 'set', 'serverPort', String(port)], {
              timeoutMs: PROBE_TIMEOUT_MS,
              env,
            });
          } catch (err) {
            const msg = errorText(err);
            if (isAgentAccessBlockedMessage(msg)) {
              const openArtifacts = await this.detectStatus();
              return {
                status: 'blocked',
                action: req.action,
                message:
                  'Open Artifacts blocked this config edit because the server inherited an agent session environment (agentAccess: protected). Run the command below in your own terminal.',
                manualCommands,
                openArtifacts,
              };
            }
            throw err;
          }
          // Restart daemon if it was running so the new port takes effect immediately.
          const current = await this.detectStatus();
          if (current.daemon.running && current.daemon.port !== port) {
            await this.execFn('open-artifacts', ['daemon', 'restart'], {
              timeoutMs: 30_000,
              env,
            });
          }
          const openArtifacts = await this.detectStatus();
          return {
            status: 'ok',
            action: req.action,
            message: `Configured Open Artifacts daemon port to ${port}.`,
            openArtifacts,
          };
        }

        case 'start-daemon': {
          await this.execFn('open-artifacts', ['daemon', 'ensure'], {
            timeoutMs: 30_000,
            env,
          });
          const openArtifacts = await this.detectStatus();
          return {
            status: 'ok',
            action: req.action,
            message: openArtifacts.daemon.url
              ? `Open Artifacts daemon running at ${openArtifacts.daemon.url}.`
              : 'Open Artifacts daemon started.',
            openArtifacts,
          };
        }

        case 'restart-daemon': {
          await this.execFn('open-artifacts', ['daemon', 'restart'], {
            timeoutMs: 30_000,
            env,
          });
          const openArtifacts = await this.detectStatus();
          return {
            status: 'ok',
            action: req.action,
            message: openArtifacts.daemon.url
              ? `Open Artifacts daemon restarted at ${openArtifacts.daemon.url}.`
              : 'Open Artifacts daemon restarted.',
            openArtifacts,
          };
        }
      }
    } catch (err) {
      throw new OpenArtifactsCommandError(errorText(err), manualCommands);
    } finally {
      this.busy = false;
    }
  }

  private async installHarness(harness: OpenArtifactsHarnessId, env: NodeJS.ProcessEnv): Promise<void> {
    switch (harness) {
      case 'antigravity':
        await this.execFn(
          'agy',
          ['plugin', 'install', 'https://github.com/openartifactsai/open-artifacts-agy'],
          { env },
        );
        return;

      case 'claude-code':
        await this.execFn(
          'claude',
          ['plugin', 'marketplace', 'add', 'openartifactsai/open-artifacts-claude-code'],
          { env },
        );
        await this.execFn(
          'claude',
          ['plugin', 'install', 'open-artifacts@open-artifacts'],
          { env },
        );
        return;

      case 'codex':
        await this.execFn(
          'codex',
          ['plugin', 'marketplace', 'add', 'openartifactsai/open-artifacts-codex'],
          { env },
        );
        await this.execFn(
          'codex',
          ['plugin', 'add', 'open-artifacts@open-artifacts'],
          { env },
        );
        return;

      case 'grok':
        await this.execFn(
          'grok',
          ['plugin', 'install', 'openartifactsai/open-artifacts-grok', '--trust'],
          { env },
        );
        return;

      case 'hermes': {
        const pluginDir = join(this.homeDir, '.hermes', 'plugins', 'open-artifacts');
        const skillsDir = join(this.homeDir, '.hermes', 'skills');
        if (!this.exists(pluginDir)) {
          await this.execFn(
            'git',
            ['clone', '--depth', '1', 'https://github.com/openartifactsai/open-artifacts-hermes', pluginDir],
            { env },
          );
        } else {
          await this.execFn('git', ['-C', pluginDir, 'pull', '--ff-only'], { env });
        }
        await this.execFn('hermes', ['plugins', 'enable', 'open-artifacts'], { env });
        await this.execFn(
          'hermes',
          ['config', 'set', 'plugins.entries.open-artifacts.allow_gateway_injection', 'true'],
          { env },
        );
        await this.execFn(
          'node',
          [
            join(pluginDir, 'skills', 'open-artifacts', 'scripts', 'open-artifacts.mjs'),
            'skill',
            'install',
            '--command',
            'open-artifacts',
            '--dir',
            skillsDir,
            '--harness',
            'hermes',
          ],
          { env },
        );
        return;
      }
    }
  }

  private async installSharedSkill(env: NodeJS.ProcessEnv): Promise<void> {
    const tempRoot = await this.makeTempDir('kookr-open-artifacts-skills-');
    try {
      await this.execFn(
        'git',
        ['clone', '--depth', '1', 'https://github.com/openartifactsai/open-artifacts-skills', tempRoot],
        { env },
      );
      const srcDir = join(tempRoot, 'skills', 'open-artifacts');
      if (!this.exists(srcDir)) {
        throw new Error('Cloned open-artifacts-skills repository did not contain skills/open-artifacts.');
      }
      const destDir = join(this.homeDir, '.agents', 'skills', 'open-artifacts');
      const stagingDir = `${destDir}.tmp-${Date.now()}`;
      const backupDir = `${destDir}.bak-${Date.now()}`;
      await this.copyDir(srcDir, stagingDir);
      const hadExisting = this.exists(destDir);
      try {
        if (hadExisting) {
          await this.renamePath(destDir, backupDir);
        }
        await this.renamePath(stagingDir, destDir);
        if (hadExisting) {
          await this.removePath(backupDir).catch(() => {});
        }
      } catch (err) {
        if (hadExisting && this.exists(backupDir) && !this.exists(destDir)) {
          await this.renamePath(backupDir, destDir).catch(() => {});
        }
        await this.removePath(stagingDir).catch(() => {});
        throw err;
      }
    } finally {
      await this.removePath(tempRoot).catch(() => {});
    }
  }
}
