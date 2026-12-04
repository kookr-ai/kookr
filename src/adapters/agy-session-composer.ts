/**
 * Per-session Antigravity CLI (`agy`) workspace composer.
 *
 * Antigravity discovers hooks, skills, plugins, and agents from `.agents/`
 * inside any workspace directory, including directories attached via
 * `--add-dir <sessionDir>`. Composing a dedicated ephemeral session directory
 * lets Kookr inject:
 *
 *   <sessionDir>/
 *     settings.json                              <- passed to --settings (altScreenMode: "never", permissions)
 *     .agents/hooks.json                         <- Kookr monitoring hooks + stop-nudge + unattended deny
 *     .agents/plugins.json                       <- declares <sessionDir>/plugins
 *     plugins/kookr-toolkit/                     <- staged native Antigravity view of kookr-toolkit
 *       .antigravity-plugin/plugin.json -> ...   <- (or generated fallback plugin.json)
 *       skills -> <pluginDir>/skills
 *       hooks -> <pluginDir>/hooks
 *       hooks.json -> <pluginDir>/hooks.json
 *       agents/*.md                              <- translated Claude agent frontmatter -> Antigravity tiers
 *     plugins/workspace-claude-compat/           <- optional bridge for <cwd>/.claude/{skills,agents}
 *
 * Neither the user's repo (`cwd`) nor `~/.gemini/config/` is ever mutated.
 *
 * Ordering invariant: empirically verified against `agy 1.5.23`, Antigravity
 * sorts `workspacePaths` lexicographically and uses `workspacePaths[0]` as the
 * default `cwd` for `run_command`. Naming the ephemeral directory with a
 * leading `~` (ASCII 126, higher than every letter/digit) under `tmpdir()`
 * ensures the user's real workspace sorts first for `/home/...`, `/Users/...`,
 * `/opt/...`, and `/tmp/<normal-name>`.
 */
import { access, mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildHookCommand } from '../core/hook-writer-paths.js';
import { buildAgySettings, type AgyEphemeralSettings } from './agy-launch-args.js';

export const AGY_HOOK_TIMEOUT_SECONDS = 10;
export const AGY_STOP_NUDGE_TIMEOUT_SECONDS = 15;
export const AGY_TOOLKIT_PLUGIN_NAME = 'kookr-toolkit';
export const AGY_WORKSPACE_COMPAT_PLUGIN_NAME = 'workspace-claude-compat';

export interface AgyHookCommandEntry {
  type: 'command';
  command: string;
  timeout: number;
}

export interface AgyHookMatcherGroup {
  matcher: string;
  hooks: AgyHookCommandEntry[];
}

export interface AgyNamedHookSpec {
  enabled?: boolean;
  SessionStart?: AgyHookCommandEntry[];
  PreInvocation?: AgyHookCommandEntry[];
  PostInvocation?: AgyHookCommandEntry[];
  PreToolUse?: AgyHookMatcherGroup[];
  PostToolUse?: AgyHookMatcherGroup[];
  Stop?: AgyHookCommandEntry[];
}

export type AgyHooksConfig = Record<string, AgyNamedHookSpec>;

export interface AgySessionFs {
  mkdir: (p: string, opts: { recursive: true }) => Promise<unknown>;
  writeFile: (p: string, data: string) => Promise<void>;
  readFile: (p: string, encoding: BufferEncoding) => Promise<string>;
  access: (p: string) => Promise<void>;
  symlink: (target: string, path: string) => Promise<void>;
  readdir: (p: string) => Promise<string[]>;
}

const defaultFs: AgySessionFs = {
  mkdir: (p, opts) => mkdir(p, opts),
  writeFile: (p, data) => writeFile(p, data, 'utf8'),
  readFile: (p, encoding) => readFile(p, encoding),
  access: (p) => access(p),
  symlink: (target, path) => symlink(target, path),
  readdir: (p) => readdir(p),
};

const CLAUDE_MODEL_TO_AGY_TIER: Readonly<Record<string, string>> = {
  haiku: 'flash_lite',
  sonnet: 'inherit',
  opus: 'pro',
  inherit: 'inherit',
  flash_lite: 'flash_lite',
  flash: 'flash',
  pro: 'pro',
};

/**
 * Translate a Claude Code agent definition Markdown file (`agents/<name>.md`)
 * so Antigravity's strict plugin agent loader accepts it:
 * - Maps Claude model tiers (`sonnet` -> `inherit`, `opus` -> `pro`, `haiku` -> `flash_lite`).
 * - Normalizes scalar comma/space-separated `skills: foo` into a YAML string list
 *   so Antigravity's `[]string` YAML unmarshaler does not reject it.
 * - Drops Claude-only `tools:` frontmatter lines that name Claude tools rather
 *   than Antigravity tools.
 *
 * Pure function; returns the body untouched when no YAML frontmatter is present.
 */
export function translateClaudeAgentMarkdownForAgy(content: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n[\s\S]*)$/.exec(content);
  if (!match) return content;

  const frontmatterLines = match[1].split(/\r?\n/);
  const body = match[2];
  const outLines: string[] = [];

  for (let i = 0; i < frontmatterLines.length; i += 1) {
    const line = frontmatterLines[i];
    const modelMatch = /^model\s*:\s*(.+?)\s*$/.exec(line);
    if (modelMatch) {
      const rawModel = modelMatch[1].replace(/^['"]|['"]$/g, '').toLowerCase();
      const mapped = CLAUDE_MODEL_TO_AGY_TIER[rawModel] ?? 'inherit';
      outLines.push(`model: ${mapped}`);
      continue;
    }

    // Scalar `skills: a, b` -> YAML list (`skills:\n  - a\n  - b`).
    // Preserve already-list `skills:` blocks (`skills:\n  - ...`).
    const skillsMatch = /^skills\s*:\s*(.+?)\s*$/.exec(line);
    if (skillsMatch) {
      const val = skillsMatch[1].trim();
      if (val.startsWith('[')) {
        outLines.push(line);
      } else {
        const items = val
          .split(',')
          .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
          .filter(Boolean);
        if (items.length > 0) {
          outLines.push('skills:');
          for (const item of items) {
            outLines.push(`  - ${item}`);
          }
        }
      }
      continue;
    }

    // Skip Claude-specific `tools:` frontmatter (single-line or indented block).
    if (/^tools\s*:/.test(line)) {
      while (i + 1 < frontmatterLines.length && /^\s+/.test(frontmatterLines[i + 1])) {
        i += 1;
      }
      continue;
    }

    outLines.push(line);
  }

  return `---\n${outLines.join('\n')}\n---${body}`;
}

export interface BuildAgyHooksConfigOptions {
  tmuxName: string;
  hookFile: string;
  serverPort?: number;
  writerPath?: string;
  stopNudgePath?: string;
  hookBridgePath?: string;
  nodePath?: string;
  /** When true (unattended/autonomous task), inject a PreToolUse deny hook for `ask_question`. */
  unattended?: boolean;
  timeoutSeconds?: number;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Build the per-session `.agents/hooks.json` for a managed Antigravity launch:
 * - `kookr-monitoring`: pipes every lifecycle event into `kookr-hook-writer`
 *   (which writes empty stdout so PreToolUse is 100% passive and never denies).
 * - `kookr-stop-nudge`: runs `kookr-stop-nudge.js` through the Agy hook bridge
 *   on `Stop` so completion-ready reminders work identically to Claude Code.
 * - `kookr-unattended-deny`: when `unattended` is true, hard-denies
 *   `ask_question` so an autonomous run fails fast and flags `operatorNeeded`.
 */
export function buildAgyHooksConfig(opts: BuildAgyHooksConfigOptions): AgyHooksConfig {
  const nodePath = opts.nodePath ?? process.execPath;
  const timeout = opts.timeoutSeconds ?? AGY_HOOK_TIMEOUT_SECONDS;
  const monitorCmd = buildHookCommand({
    tmuxName: opts.tmuxName,
    hookFile: opts.hookFile,
    serverPort: opts.serverPort,
    writerPath: opts.writerPath,
    nodePath,
  });
  const monitorEntry: AgyHookCommandEntry = { type: 'command', command: monitorCmd, timeout };

  const config: AgyHooksConfig = {
    'kookr-monitoring': {
      SessionStart: [monitorEntry],
      PreInvocation: [monitorEntry],
      PreToolUse: [{ matcher: '*', hooks: [monitorEntry] }],
      PostToolUse: [{ matcher: '*', hooks: [monitorEntry] }],
      Stop: [monitorEntry],
    },
  };

  if (opts.stopNudgePath && opts.hookBridgePath) {
    const bridgedNudgeCmd =
      `${shellQuote(nodePath)} ${shellQuote(opts.hookBridgePath)} -- ` +
      `${shellQuote(nodePath)} ${shellQuote(opts.stopNudgePath)}`;
    config['kookr-stop-nudge'] = {
      Stop: [
        {
          type: 'command',
          command: bridgedNudgeCmd,
          timeout: AGY_STOP_NUDGE_TIMEOUT_SECONDS,
        },
      ],
    };
  }

  if (opts.unattended) {
    const denyReason =
      'Interactive tool ask_question is denied for unattended Kookr tasks. ' +
      'Proceed autonomously or report the blocker clearly.';
    const denyPayload = JSON.stringify({ decision: 'deny', reason: denyReason });
    const denyCmd = `${shellQuote(nodePath)} -e ${shellQuote(`process.stdout.write(${JSON.stringify(denyPayload)} + "\\n")`)}`;
    config['kookr-unattended-deny'] = {
      PreToolUse: [
        {
          matcher: 'ask_question',
          hooks: [{ type: 'command', command: denyCmd, timeout: 5 }],
        },
      ],
    };
  }

  return config;
}

export interface ComposeAgySessionOptions {
  /** Absolute path to the ephemeral session directory (must sort after `cwd`). */
  sessionDir: string;
  /** Workspace cwd the agent operates in (checked for `.claude/{skills,agents}`). */
  cwd: string;
  /** Monitoring & lifecycle hook options. */
  hooks: BuildAgyHooksConfigOptions;
  /** Claude-style permission allowlist from `buildAgentLaunchContext`. */
  permissionAllowlist?: readonly string[];
  /** Resolved path to `kookr-toolkit` plugin directory, if available. */
  toolkitPluginDir?: string;
  /** Filesystem seam for unit tests. */
  fs?: Partial<AgySessionFs>;
}

export interface ComposedAgySession {
  sessionDir: string;
  hooksPath: string;
  settingsPath: string;
  pluginsConfigPath: string;
  hooksConfig: AgyHooksConfig;
  settings: AgyEphemeralSettings;
  stagedPlugins: string[];
  translatedAgentCount: number;
}

/**
 * Populate the ephemeral session directory used with `agy --add-dir` and
 * `agy --settings`. Idempotent per directory; missing optional plugin or
 * workspace `.claude/` trees degrade gracefully.
 */
export async function composeAgySession(opts: ComposeAgySessionOptions): Promise<ComposedAgySession> {
  const fs: AgySessionFs = { ...defaultFs, ...opts.fs };
  const agentsRoot = join(opts.sessionDir, '.agents');
  const pluginsDir = join(opts.sessionDir, 'plugins');
  await fs.mkdir(agentsRoot, { recursive: true });
  await fs.mkdir(pluginsDir, { recursive: true });

  // 1. Monitoring + stop-nudge + unattended-deny hooks (+ toolkit hooks merged
  // directly into .agents/hooks.json because agy's hooks_manager loads
  // workspace .agents/hooks.json, not hooks.json inside plugins.json entries).
  const hooksConfig = buildAgyHooksConfig(opts.hooks);
  if (opts.toolkitPluginDir) {
    await mergeToolkitHooksIntoConfig(fs, opts.toolkitPluginDir, hooksConfig);
  }
  const hooksPath = join(agentsRoot, 'hooks.json');
  await fs.writeFile(hooksPath, JSON.stringify(hooksConfig, null, 2));

  // 2. Ephemeral --settings JSON (altScreenMode: never + translated permissions)
  const settings = buildAgySettings({ permissionAllowlist: opts.permissionAllowlist });
  const settingsPath = join(opts.sessionDir, 'settings.json');
  await fs.writeFile(settingsPath, JSON.stringify(settings, null, 2));

  // 3. Stage plugins (kookr-toolkit + optional workspace .claude/{skills,agents} bridge)
  const stagedPlugins: string[] = [];
  let translatedAgentCount = 0;

  if (opts.toolkitPluginDir) {
    const toolkitResult = await stageToolkitPlugin(fs, opts.toolkitPluginDir, pluginsDir);
    if (toolkitResult.staged) {
      stagedPlugins.push(AGY_TOOLKIT_PLUGIN_NAME);
      translatedAgentCount += toolkitResult.translatedAgents;
    }
  }

  const compatResult = await stageWorkspaceClaudeCompatPlugin(fs, opts.cwd, pluginsDir);
  if (compatResult.staged) {
    stagedPlugins.push(AGY_WORKSPACE_COMPAT_PLUGIN_NAME);
    translatedAgentCount += compatResult.translatedAgents;
  }

  const pluginsConfigPath = join(agentsRoot, 'plugins.json');
  const pluginsJson = {
    entries: stagedPlugins.length > 0 ? [{ path: pluginsDir }] : [],
  };
  await fs.writeFile(pluginsConfigPath, JSON.stringify(pluginsJson, null, 2));

  return {
    sessionDir: opts.sessionDir,
    hooksPath,
    settingsPath,
    pluginsConfigPath,
    hooksConfig,
    settings,
    stagedPlugins,
    translatedAgentCount,
  };
}

async function pathExists(fs: AgySessionFs, p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function copyTranslatedAgents(
  fs: AgySessionFs,
  sourceAgentsDir: string,
  destAgentsDir: string,
): Promise<number> {
  let entries: string[];
  try {
    entries = await fs.readdir(sourceAgentsDir);
  } catch {
    return 0;
  }
  const mdFiles = entries.filter((name) => name.endsWith('.md') && !name.startsWith('.'));
  if (mdFiles.length === 0) return 0;

  await fs.mkdir(destAgentsDir, { recursive: true });
  let count = 0;
  for (const name of mdFiles) {
    try {
      const raw = await fs.readFile(join(sourceAgentsDir, name), 'utf8');
      const translated = translateClaudeAgentMarkdownForAgy(raw);
      await fs.writeFile(join(destAgentsDir, name), translated);
      count += 1;
    } catch {
      /* skip unreadable agent file */
    }
  }
  return count;
}

async function stageToolkitPlugin(
  fs: AgySessionFs,
  toolkitPluginDir: string,
  destPluginsDir: string,
): Promise<{ staged: boolean; translatedAgents: number }> {
  const hasAgyManifest = await pathExists(fs, join(toolkitPluginDir, '.antigravity-plugin', 'plugin.json'));
  const hasClaudeManifest = await pathExists(fs, join(toolkitPluginDir, '.claude-plugin', 'plugin.json'));
  if (!hasAgyManifest && !hasClaudeManifest) {
    return { staged: false, translatedAgents: 0 };
  }

  const dest = join(destPluginsDir, AGY_TOOLKIT_PLUGIN_NAME);
  await fs.mkdir(dest, { recursive: true });

  if (hasAgyManifest) {
    await safeSymlink(fs, join(toolkitPluginDir, '.antigravity-plugin'), join(dest, '.antigravity-plugin'));
  } else {
    await fs.writeFile(
      join(dest, 'plugin.json'),
      JSON.stringify({ name: AGY_TOOLKIT_PLUGIN_NAME, version: '0.0.0' }, null, 2),
    );
  }

  if (await pathExists(fs, join(toolkitPluginDir, 'skills'))) {
    await safeSymlink(fs, join(toolkitPluginDir, 'skills'), join(dest, 'skills'));
  }
  if (await pathExists(fs, join(toolkitPluginDir, 'hooks'))) {
    await safeSymlink(fs, join(toolkitPluginDir, 'hooks'), join(dest, 'hooks'));
  }
  // Note: plugin/hooks.json stays at the plugin root for standalone
  // `agy plugin install` users; for Kookr-managed `--add-dir` sessions,
  // `mergeToolkitHooksIntoConfig` merges those hooks directly into
  // `.agents/hooks.json` with resolved paths so hooks_manager loads them
  // reliably (and omitting the symlink here prevents double-execution if a
  // future `agy` release also loads hooks from plugins.json entries).

  const translatedAgents = await copyTranslatedAgents(
    fs,
    join(toolkitPluginDir, 'agents'),
    join(dest, 'agents'),
  );

  return { staged: true, translatedAgents };
}

async function stageWorkspaceClaudeCompatPlugin(
  fs: AgySessionFs,
  cwd: string,
  destPluginsDir: string,
): Promise<{ staged: boolean; translatedAgents: number }> {
  const claudeSkills = join(cwd, '.claude', 'skills');
  const claudeAgents = join(cwd, '.claude', 'agents');
  const hasSkills = await pathExists(fs, claudeSkills);
  const hasAgents = await pathExists(fs, claudeAgents);
  if (!hasSkills && !hasAgents) {
    return { staged: false, translatedAgents: 0 };
  }

  const dest = join(destPluginsDir, AGY_WORKSPACE_COMPAT_PLUGIN_NAME);
  await fs.mkdir(dest, { recursive: true });
  await fs.writeFile(
    join(dest, 'plugin.json'),
    JSON.stringify({
      name: AGY_WORKSPACE_COMPAT_PLUGIN_NAME,
      version: '1.0.0',
      description: 'Project-scoped .claude skills and agents bridged for Antigravity CLI',
    }, null, 2),
  );

  if (hasSkills) {
    await safeSymlink(fs, claudeSkills, join(dest, 'skills'));
  }
  const translatedAgents = hasAgents
    ? await copyTranslatedAgents(fs, claudeAgents, join(dest, 'agents'))
    : 0;

  return { staged: true, translatedAgents };
}

async function safeSymlink(fs: AgySessionFs, target: string, dest: string): Promise<void> {
  try {
    await fs.symlink(target, dest);
  } catch {
    /* fail-open if symlink already exists or target unavailable */
  }
}

/**
 * Rewrite `./hooks/<name>` paths inside a toolkit hook command to absolute
 * paths under `toolkitPluginDir`, then merge each named hook spec from
 * `<toolkitPluginDir>/hooks.json` into the session `.agents/hooks.json`.
 */
async function mergeToolkitHooksIntoConfig(
  fs: AgySessionFs,
  toolkitPluginDir: string,
  target: AgyHooksConfig,
): Promise<void> {
  const toolkitHooksPath = join(toolkitPluginDir, 'hooks.json');
  if (!(await pathExists(fs, toolkitHooksPath))) return;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(await fs.readFile(toolkitHooksPath, 'utf8')) as Record<string, unknown>;
  } catch {
    return;
  }
  const rewriteCommand = (cmd: string): string =>
    cmd.replace(/(^|\s)\.\/hooks\/([^\s'"]+)/g, (_m, lead: string, rel: string) => {
      return `${lead}${shellQuote(join(toolkitPluginDir, 'hooks', rel))}`;
    });
  const rewriteEntry = (entry: AgyHookCommandEntry): AgyHookCommandEntry => ({
    ...entry,
    command: rewriteCommand(entry.command),
  });
  const rewriteMatchers = (groups?: AgyHookMatcherGroup[]): AgyHookMatcherGroup[] | undefined =>
    groups?.map((g) => ({
      ...g,
      hooks: g.hooks.map(rewriteEntry),
    }));

  for (const [hookName, rawSpec] of Object.entries(parsed)) {
    if (!rawSpec || typeof rawSpec !== 'object' || Array.isArray(rawSpec)) continue;
    if (hookName in target) continue; // never overwrite kookr-monitoring / stop-nudge
    const spec = rawSpec as AgyNamedHookSpec;
    target[hookName] = {
      ...(spec.enabled !== undefined ? { enabled: spec.enabled } : {}),
      ...(spec.SessionStart ? { SessionStart: spec.SessionStart.map(rewriteEntry) } : {}),
      ...(spec.PreInvocation ? { PreInvocation: spec.PreInvocation.map(rewriteEntry) } : {}),
      ...(spec.PostInvocation ? { PostInvocation: spec.PostInvocation.map(rewriteEntry) } : {}),
      ...(spec.PreToolUse ? { PreToolUse: rewriteMatchers(spec.PreToolUse) } : {}),
      ...(spec.PostToolUse ? { PostToolUse: rewriteMatchers(spec.PostToolUse) } : {}),
      ...(spec.Stop ? { Stop: spec.Stop.map(rewriteEntry) } : {}),
    };
  }
}
