/**
 * Wire contract for the Open Artifacts detection and setup wizard.
 *
 * Kept in its own contract module so importing it does not widen vitest's
 * dependency fanout across unrelated suites.
 */

export const OPEN_ARTIFACTS_NPM_PACKAGE = '@openartifactsai/cli';
export const OPEN_ARTIFACTS_MIN_NODE = '22.18.0';
export const OPEN_ARTIFACTS_RECOMMENDED_PORT = 4820;
export const KOOKR_RESERVED_PORTS: readonly number[] = [4800, 4801];
export const OPEN_ARTIFACTS_REPO_URL = 'https://github.com/openartifactsai/open-artifacts';

export const OPEN_ARTIFACTS_SUPPORTED_HARNESSES = [
  'antigravity',
  'claude-code',
  'codex',
  'grok',
  'hermes',
] as const;

export type OpenArtifactsHarnessId = (typeof OPEN_ARTIFACTS_SUPPORTED_HARNESSES)[number];

export type OpenArtifactsPluginState = 'absent' | 'current' | 'outdated' | 'unknown';

export interface OpenArtifactsHarnessStatus {
  /** Harness identifier from `open-artifacts agents list --json` (e.g. `antigravity`, `claude-code`). */
  id: string;
  /** Human-readable harness name. */
  title: string;
  /** True when the CLI binary or config directory was found on this machine. */
  detected: boolean;
  /** How detection matched (`cli`, `config`, or null when undetected). */
  detectedBy: string | null;
  /** Installed plugin state for this harness. */
  pluginState: OpenArtifactsPluginState;
  /** Installed plugin version, or null when absent/unknown. */
  installedVersion: string | null;
  /** Install path on disk when present. */
  pluginPath: string | null;
  /** True when Kookr has a one-click install action for this harness. */
  installable: boolean;
  /** Equivalent manual commands the user can run in a terminal. */
  manualCommands: string[];
  /** Plain-language note (e.g. why a detected harness cannot be auto-installed). */
  note: string | null;
}

export interface OpenArtifactsDaemonStatus {
  running: boolean;
  url: string | null;
  port: number | null;
  version: string | null;
  /** True when the running daemon or configured port overlaps Kookr prod (4800) or dev (4801). */
  portConflictWithKookr: boolean;
}

export interface OpenArtifactsStatus {
  nodeVersion: string;
  nodeOk: boolean;
  cliInstalled: boolean;
  cliVersion: string | null;
  cliPath: string | null;
  sharedSkillInstalled: boolean;
  sharedSkillVersion: string | null;
  /** Value of `serverPort` in `~/.agents/open-artifacts/settings.json`, or null when unset. */
  configuredPort: number | null;
  daemon: OpenArtifactsDaemonStatus;
  harnesses: OpenArtifactsHarnessStatus[];
  summary: {
    installedCount: number;
    totalDetectedInstallable: number;
    ready: boolean;
  };
  manualCliCommand: string;
  recommendedPortCommand: string;
  checkedAt: string;
}

export type OpenArtifactsActionRequest =
  | { action: 'install-cli' }
  | { action: 'install-harness'; harness: OpenArtifactsHarnessId }
  | { action: 'install-shared-skill' }
  | { action: 'configure-port'; port?: number }
  | { action: 'start-daemon' }
  | { action: 'restart-daemon' };

export interface OpenArtifactsActionResult {
  /**
   * `ok` when the action completed and verified; `warn` when commands finished
   * but the result is still outdated or could not be verified; `blocked` when
   * an external safety gate (such as Open Artifacts' `agentAccess: protected`
   * check) requires the user to run the printed command in their own terminal.
   */
  status: 'ok' | 'warn' | 'blocked';
  action: OpenArtifactsActionRequest['action'];
  message: string;
  manualCommands?: string[];
  openArtifacts: OpenArtifactsStatus;
}

export interface OpenArtifactsActionError {
  error: string;
  manualCommands?: string[];
  openArtifacts?: OpenArtifactsStatus;
}

export function isOpenArtifactsHarnessId(value: unknown): value is OpenArtifactsHarnessId {
  return (
    typeof value === 'string' &&
    (OPEN_ARTIFACTS_SUPPORTED_HARNESSES as readonly string[]).includes(value)
  );
}

/** Single source of truth for manual CLI instructions shown in the wizard and error fallbacks. */
export function openArtifactsManualCommandsForHarness(harness: OpenArtifactsHarnessId): string[] {
  switch (harness) {
    case 'antigravity':
      return ['agy plugin install https://github.com/openartifactsai/open-artifacts-agy'];
    case 'claude-code':
      return [
        'claude plugin marketplace add openartifactsai/open-artifacts-claude-code',
        'claude plugin install open-artifacts@open-artifacts',
      ];
    case 'codex':
      return [
        'codex plugin marketplace add openartifactsai/open-artifacts-codex',
        'codex plugin add open-artifacts@open-artifacts',
      ];
    case 'grok':
      return ['grok plugin install openartifactsai/open-artifacts-grok --trust'];
    case 'hermes':
      return [
        'git clone --depth 1 https://github.com/openartifactsai/open-artifacts-hermes ~/.hermes/plugins/open-artifacts',
        'hermes plugins enable open-artifacts',
        'hermes config set plugins.entries.open-artifacts.allow_gateway_injection true',
        'node ~/.hermes/plugins/open-artifacts/skills/open-artifacts/scripts/open-artifacts.mjs skill install --command open-artifacts --dir ~/.hermes/skills --harness hermes',
      ];
  }
}

export function openArtifactsManualCommandsForAction(req: OpenArtifactsActionRequest): string[] {
  switch (req.action) {
    case 'install-cli':
      return [`npm install -g ${OPEN_ARTIFACTS_NPM_PACKAGE}`];
    case 'install-harness':
      return openArtifactsManualCommandsForHarness(req.harness);
    case 'install-shared-skill':
      return ['npx skills add openartifactsai/open-artifacts-skills -g'];
    case 'configure-port': {
      const port = req.port ?? OPEN_ARTIFACTS_RECOMMENDED_PORT;
      return [
        `open-artifacts config set serverPort ${port}`,
        'open-artifacts daemon restart',
      ];
    }
    case 'start-daemon':
      return ['open-artifacts daemon ensure'];
    case 'restart-daemon':
      return ['open-artifacts daemon restart'];
  }
}
