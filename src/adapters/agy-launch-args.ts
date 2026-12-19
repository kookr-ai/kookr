/**
 * Antigravity CLI (`agy`) launch argv and ephemeral `--settings` builder.
 *
 * Pure helpers, unit-testable without spawning `agy`. Every flag here is
 * grounded in `agy 1.5.23 --help` and live PTY smoke verification:
 *   - `--add-dir <sessionDir>`: injects Kookr's per-session `.agents/hooks.json`
 *     and `.agents/plugins.json` without mutating the user's repo or `~/.gemini`.
 *   - `--settings <settingsPath>`: ephemeral per-session settings JSON
 *     (`altScreenMode: "never"` for dtach scrollback + translated permission
 *     allowlist).
 *   - `--dangerously-skip-permissions`: opt-in permission bypass.
 *   - `--model <id>` / `--effort <level>`: per-task or configured overrides.
 *   - `--resume <conversationId>`: native session continuation.
 */

/** Env var overriding the Antigravity CLI binary path (default: `agy`). */
export const AGY_AGENT_BIN_ENV = 'KOOKR_AGY_BIN';

/** Env var overriding the default Antigravity CLI model (default: {@link DEFAULT_AGY_MODEL}). */
export const AGY_MODEL_ENV = 'KOOKR_AGY_MODEL';

/**
 * Default Antigravity CLI model used when neither a per-task model pin nor
 * `KOOKR_AGY_MODEL` is set.
 */
export const DEFAULT_AGY_MODEL = 'gemini-helium-xhigh';

const HELIUM_EFFORT_SUFFIXES = new Set(['low', 'medium', 'high', 'xhigh']);
const HELIUM_MODEL_SUFFIX_RE = /^gemini-helium-(low|medium|high|xhigh)$/;

export interface AgyEphemeralSettings {
  altScreenMode: 'never';
  permissions?: {
    allow?: string[];
  };
}

export interface BuildAgyLaunchArgsOptions {
  /** Per-session directory carrying `.agents/hooks.json` and `.agents/plugins.json`. */
  sessionDir: string;
  /** Path to the per-session ephemeral settings JSON file passed to `--settings`. */
  settingsPath: string;
  /** Opt-in permission bypass (`--dangerously-skip-permissions`). */
  bypassAllPermissions?: boolean;
  /** Validated model pin (`--model <id>`). */
  model?: string;
  /** Validated reasoning effort (`--effort <level>`). */
  effort?: string;
  /** Prior Antigravity conversation ID to resume (`--resume <id>`). */
  resumeSessionId?: string;
}

/**
 * Resolve the model for an Antigravity launch: explicit per-task pin >
 * `KOOKR_AGY_MODEL` env > {@link DEFAULT_AGY_MODEL} (`gemini-helium-xhigh`).
 *
 * Antigravity CLI rejects mismatched `--model <id>-<effort>` + `--effort <other>`
 * pairs (for example `--model gemini-helium-xhigh --effort medium` exits 1).
 * When falling back to the default Helium model with an explicit `effort`,
 * select the matching `gemini-helium-<effort>` variant so the flags agree.
 */
export function resolveAgyModel(
  requestedModel?: string,
  env: NodeJS.ProcessEnv = process.env,
  effort?: string,
): string {
  if (requestedModel && requestedModel.trim()) return requestedModel.trim();
  const fromEnv = env[AGY_MODEL_ENV]?.trim();
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  if (effort && HELIUM_EFFORT_SUFFIXES.has(effort)) {
    return `gemini-helium-${effort}`;
  }
  return DEFAULT_AGY_MODEL;
}

export interface ResolvedAgyModelAndEffort {
  model: string;
  effort?: string;
}

/**
 * Resolve both `model` and `effort` for an Antigravity launch in one place.
 *
 * Antigravity CLI exits 1 when a `gemini-helium-<level>` model id is paired
 * with a disagreeing `--effort` flag (for example `--model gemini-helium-low
 * --effort high` when `--model-tier small` runs under a configured default
 * effort, or `--model gemini-helium-xhigh --effort max`). Whenever the resolved
 * model is a suffixed Gemini Helium variant and an effort is present, align the
 * effort flag to that model's suffix so `agy` never rejects the launch.
 */
export function resolveAgyLaunchModelAndEffort(
  requestedModel?: string,
  env: NodeJS.ProcessEnv = process.env,
  effort?: string,
): ResolvedAgyModelAndEffort {
  const model = resolveAgyModel(requestedModel, env, effort);
  if (!effort) return { model };
  const heliumMatch = HELIUM_MODEL_SUFFIX_RE.exec(model);
  if (heliumMatch) {
    return { model, effort: heliumMatch[1] };
  }
  return { model, effort };
}

/**
 * Translate Kookr's Claude-style `permissionAllowlist` entries (e.g.,
 * `Bash(git *)`, `Read(/path/**)`, `Write(/path/**)`) into Antigravity's
 * `action(target)` permission rule syntax (`command(git)`, `read_file(...)`,
 * `write_file(...)`).
 *
 * Security invariant: never widen an argument-scoped `Bash(...)` rule (such as
 * `Bash(curl *http://127.0.0.1:4800/api/tasks*)`) into an unrestricted
 * `command(curl)`. Only rules with safe literal command/subcommand tokens and
 * an optional trailing wildcard `*` are translated; complex globs are skipped
 * fail-closed so `agy` prompts unless `bypassAllPermissions` is explicitly on.
 */
export function translateAllowlistForAgy(claudeAllowlist: readonly string[]): string[] {
  const out = new Set<string>();
  for (const rule of claudeAllowlist) {
    const bashMatch = /^Bash\((.+)\)$/.exec(rule);
    if (bashMatch) {
      const inner = bashMatch[1].trim();
      const parts = inner.split(/\s+/);
      const trailingWildcard = parts.length > 1 && parts[parts.length - 1] === '*';
      const prefixTokens = trailingWildcard ? parts.slice(0, -1) : parts;
      if (
        prefixTokens.length > 0 &&
        prefixTokens.every((tok) => /^[A-Za-z0-9._/@:-]+$/.test(tok))
      ) {
        out.add(`command(${prefixTokens.join(' ')})`);
      }
      continue;
    }
    const readMatch = /^Read\((.+)\)$/.exec(rule);
    if (readMatch) {
      const target = readMatch[1].replace(/\/\*\*$/, '').replace(/^\/\//, '/');
      if (target) out.add(`read_file(${target})`);
      continue;
    }
    const writeMatch = /^Write\((.+)\)$/.exec(rule);
    if (writeMatch) {
      const target = writeMatch[1].replace(/\/\*\*$/, '').replace(/^\/\//, '/');
      if (target) out.add(`write_file(${target})`);
    }
  }
  return [...out];
}

/**
 * Build the ephemeral `--settings` JSON object for a managed `agy` session.
 * Always disables alternate-screen mode (`altScreenMode: "never"`) so dtach
 * captures linear scrollback and pane semantics stay readable.
 */
export function buildAgySettings(opts: { permissionAllowlist?: readonly string[] } = {}): AgyEphemeralSettings {
  const allow = opts.permissionAllowlist ? translateAllowlistForAgy(opts.permissionAllowlist) : [];
  return {
    altScreenMode: 'never',
    ...(allow.length > 0 ? { permissions: { allow } } : {}),
  };
}

/**
 * Build the interactive argv for `agy` under `LocalDtachBackend`. The initial
 * prompt is delivered through the terminal after readiness (never on argv) so
 * large prompts cannot hit `ARG_MAX` or leak into process lists.
 */
export function buildAgyLaunchArgs(opts: BuildAgyLaunchArgsOptions): string[] {
  const args: string[] = [
    '--add-dir',
    opts.sessionDir,
    '--settings',
    opts.settingsPath,
  ];
  if (opts.bypassAllPermissions) {
    args.push('--dangerously-skip-permissions');
  }
  if (opts.model) {
    args.push('--model', opts.model);
  }
  if (opts.effort) {
    args.push('--effort', opts.effort);
  }
  if (opts.resumeSessionId) {
    args.push('--resume', opts.resumeSessionId);
  }
  return args;
}
