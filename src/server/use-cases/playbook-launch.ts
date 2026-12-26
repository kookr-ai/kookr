import { readFile } from 'node:fs/promises';
import { basename, join, posix, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { parsePlaybook, interpolateParameters } from '../../core/playbook-parser.js';
import { readEvolutionConfig } from '../../core/evolution-config.js';
import { userPlaybooksDir, pluginPlaybooksDir } from '../../core/playbook-discovery.js';
import { isPathInside, resolvePlaybookInScope } from '../../core/playbook-paths.js';
import { getProjectId, projectDisplayName, projectIdFromRepoSpecifier } from '../../core/project-identity.js';
import type { AgentSelection } from '../../core/agent-types.js';
import type { PlaybookParameter, PlaybookScope } from '../../core/playbook.js';
import type { Playbook } from '../../shared/contracts/playbook.js';
import { canonicalizeCwd } from '../cwd.js';
import type { LaunchOpts } from '../launch-service.js';
import type { DeliveryPolicy } from '../worktree-guardrails.js';
import { normalizePromptFileReferences } from '../prompt-file-paths.js';
import { expandConfiguredCwd } from '../cwd-paths.js';
import { inspectPlaybookDefaultBranchDrift } from '../checkout-auto-sync.js';

export interface PreparePlaybookLaunchInput {
  /**
   * Legacy field. When split fields are omitted this is both catalog source
   * and execution target.
   */
  cwd?: string;
  /** CWD whose .kookr/playbooks directory supplies playbook definitions. */
  playbookSourceCwd?: string;
  /** CWD where the task should execute. */
  taskTargetCwd?: string;
  /**
   * Set by route adapters when taskTargetCwd was intentionally supplied.
   * Legacy `cwd` plus playbook frontmatter `cwd:` remains valid.
   */
  taskTargetCwdExplicit?: boolean;
  /** Explicit project identity requested by the launch surface. */
  projectId?: string;
  playbookPath: string;
  parameterValues: Record<string, string>;
  agentType?: AgentSelection;
  /** Optional per-launch reasoning-effort pin, forwarded to `launchTask` unchanged. */
  effort?: string;
  /** Optional per-launch model pin, forwarded to `launchTask` unchanged. */
  model?: string;
  /** Explicit user-relaunch lineage; never inferred from playbook identity. */
  parentTaskId?: string;
  /** Where to read the playbook file from. Defaults to 'project' for back-compat. */
  scope?: PlaybookScope;
  /**
   * Parameter names the caller typed itself (e.g. `kookr spawn --param`), as
   * opposed to values the launch surface fills in. When set, a name the
   * playbook does not declare throws {@link UndeclaredPlaybookParameterError}
   * right after parsing, before any required-parameter check, so a misspelled
   * name is reported as such rather than as the required parameter it missed.
   */
  callerParameterNames?: readonly string[];
}

/** A launch named parameters that the playbook does not declare (issue #3863). */
export class UndeclaredPlaybookParameterError extends Error {
  constructor(playbookPath: string, undeclared: readonly string[], declared: readonly string[]) {
    const declaredList = declared.length > 0 ? declared.join(', ') : '(none)';
    super(
      `Playbook ${playbookPath} does not declare parameter(s): ${undeclared.join(', ')}. `
        + `Declared parameters: ${declaredList}.`,
    );
    this.name = 'UndeclaredPlaybookParameterError';
  }
}

export interface NormalizedPlaybookLaunchInput extends PreparePlaybookLaunchInput {
  playbookSourceCwd: string;
  taskTargetCwd: string;
  taskTargetCwdExplicit: boolean;
}

export interface PreparedPlaybookLaunch {
  playbook: ReturnType<typeof parsePlaybook>;
  launchOpts: LaunchOpts;
  deliveryPolicy: DeliveryPolicy;
}

/**
 * Derive the delivery policy for a playbook launch. `deliveryMode:
 * self-advancing` opts a dependent-phase chain into the self-advancing contract
 * (umbrella #2711); otherwise the existing `deliveryPreAuthorized` shape applies
 * unchanged (pre-authorized by default, `ask-first` when explicitly `false`).
 */
function resolveDeliveryPolicy(playbook: Pick<Playbook, 'deliveryMode' | 'deliveryPreAuthorized'>): DeliveryPolicy {
  if (playbook.deliveryMode === 'self-advancing') return 'self-advancing';
  return playbook.deliveryPreAuthorized === false ? 'ask-first' : 'pre-authorized';
}

export async function preparePlaybookLaunch(input: PreparePlaybookLaunchInput): Promise<LaunchOpts> {
  return (await preparePlaybookLaunchWithMetadata(input)).launchOpts;
}

export async function preparePlaybookLaunchWithMetadata(input: PreparePlaybookLaunchInput): Promise<PreparedPlaybookLaunch> {
  const normalized = normalizePlaybookLaunchInput(input);
  const scope: PlaybookScope = input.scope ?? 'project';
  const playbooksDir = resolvePlaybooksDir(scope, normalized.playbookSourceCwd);
  if (playbooksDir === undefined) {
    throw new Error(`No playbooks directory available for scope "${scope}" — is the kookr-toolkit plugin installed?`);
  }
  const filePath = join(playbooksDir, input.playbookPath);
  if (!isPathInside(filePath, playbooksDir)) {
    throw new Error(`Invalid playbook path: ${input.playbookPath}`);
  }

  const content = await readFile(filePath, 'utf-8');
  // Non-project scopes use the playbooks dir itself as sourceCwd so that
  // per-scope param-snapshot keys (sourceCwd::id) stay stable across cwds.
  const sourceCwd = scope === 'project' ? normalized.playbookSourceCwd : playbooksDir;
  const playbook = parsePlaybook(content, input.playbookPath, sourceCwd, scope);
  if (input.callerParameterNames) {
    const declared = playbook.parameters.map((parameter) => parameter.name);
    const undeclared = input.callerParameterNames.filter((name) => !declared.includes(name));
    if (undeclared.length > 0) {
      throw new UndeclaredPlaybookParameterError(input.playbookPath, undeclared, declared);
    }
  }
  const criteria = playbook.checklist.length > 0
    ? playbook.checklist.map((item) => `- ${item}`).join('\n')
    : undefined;

  const requestedTargetCwd = expandConfiguredCwd(normalized.taskTargetCwd);
  const playbookPinnedCwd = playbook.cwd ? expandConfiguredCwd(playbook.cwd) : undefined;
  if (
    playbookPinnedCwd
    && normalized.taskTargetCwdExplicit
    && canonicalizeCwd(playbookPinnedCwd) !== canonicalizeCwd(requestedTargetCwd)
  ) {
    throw new Error(
      `Playbook "${playbook.name}" pins working directory ${playbookPinnedCwd}; `
      + `cannot override with requested target ${requestedTargetCwd}.`,
    );
  }

  const effectiveCwd = playbookPinnedCwd ?? requestedTargetCwd;
  if (effectiveCwd && !existsSync(effectiveCwd)) {
    throw new Error(
      `Playbook "${playbook.name}" requires working directory ${effectiveCwd} which does not exist. `
      + 'Clone or create it first.',
    );
  }
  const parameterValues = await resolveParameterValuesFromLaunchContext(
    playbook.parameters,
    input.parameterValues,
    effectiveCwd,
  );
  await validatePlaybookLaunchCapabilities(playbook, parameterValues, effectiveCwd);

  const body = normalizePromptFileReferences(
    interpolateParameters(
      playbook.body,
      playbook.parameters,
      withBlankOptionalParameters(playbook.parameters, parameterValues),
    ),
    effectiveCwd,
  );
  const otherTierCopies = await differingCopiesInOtherTiers(
    input.playbookPath,
    scope,
    normalized.playbookSourceCwd,
    filePath,
    content,
  );
  const defaultBranchDrift = scope === 'project'
    ? await inspectPlaybookDefaultBranchDrift(
        normalized.playbookSourceCwd,
        posix.join('.kookr', 'playbooks', input.playbookPath),
        content,
        { targetCwd: effectiveCwd },
      )
    : null;
  const prompt = `${playbookContextHeader(playbook, filePath, otherTierCopies, defaultBranchDrift?.note)}\n\n${body}`;

  // Derive project ID from the first parameter with source: tracked-projects.
  // Project-drawer launches can also send an explicit projectId. Accept it
  // only when it matches any tracked-project value and the target cwd.
  const parameterProjectId = projectIdFromTrackedProjectParam(playbook, parameterValues);
  const requestedProjectId = normalizeRequestedProjectId(input.projectId);
  let projectId = parameterProjectId;
  if (requestedProjectId) {
    if (parameterProjectId && requestedProjectId !== parameterProjectId) {
      throw new Error(`Requested projectId ${requestedProjectId} does not match tracked-project parameter ${parameterProjectId}.`);
    }
    const targetProjectId = await getProjectId(effectiveCwd);
    if (requestedProjectId === targetProjectId) {
      projectId = requestedProjectId;
    } else if (isStaleLocalAliasOfCwd(requestedProjectId, targetProjectId, effectiveCwd)) {
      // Self-heal: the checkout was registered as `requestedProjectId` while it
      // had no git remote, and now resolves to the hosted `targetProjectId`.
      // Attribute the task under the current identity instead of failing.
      // Newly launched tasks adopt the hosted id; tasks already recorded under
      // the local/ id keep it (their history splits at the transition).
      console.warn(
        `[playbook-launch] Upgrading stale local project id "${requestedProjectId}" to `
        + `"${targetProjectId}" for ${effectiveCwd} (checkout gained a git remote).`,
      );
      projectId = targetProjectId;
    } else {
      throw new Error(`Requested projectId ${requestedProjectId} does not match target cwd project ${targetProjectId}.`);
    }
  }
  if (!projectId) {
    const repoFullName = parameterValues.repoFullName;
    if (repoFullName) {
      projectId = projectIdFromRepoSpecifier(repoFullName) ?? undefined;
    }
  }

  return {
    playbook,
    deliveryPolicy: resolveDeliveryPolicy(playbook),
    launchOpts: {
      prompt,
      cwd: effectiveCwd,
      criteria,
      name: playbook.name,
      playbookId: playbook.id,
      playbookSource: {
        id: playbook.id,
        scope: playbook.scope,
        sourceCwd: playbook.sourceCwd,
        sourceDigest: playbook.sourceDigest,
      },
      playbookParameterValues: parameterValues,
      agentType: input.agentType,
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...playbookDefaultsLaunchOpt(playbook),
      projectId,
      dependencies: playbook.dependencies,
      ...(input.parentTaskId !== undefined ? { disableDedup: true } : {}),
      parentTaskId: input.parentTaskId,
      ...(input.parentTaskId !== undefined ? { userInitiatedRelaunch: true } : {}),
      ...(playbook.autoCloseOnSignal === undefined ? {} : { autoCloseOnSignal: playbook.autoCloseOnSignal }),
    },
  };
}

/**
 * Carry the playbook's frontmatter `model`/`effort` (#3582) and `account`/
 * `chrome` (#4329), kept apart from the launch's own pins so every caller that
 * rebuilds or overrides the pins (POST /api/tasks, chains, a `modelTier`)
 * cannot erase them or turn them into a conflict. `launchTask` merges them once
 * the agent is known.
 */
export function playbookDefaultsLaunchOpt(
  playbook: Pick<Playbook, 'model' | 'effort' | 'account' | 'chrome'>,
): Pick<LaunchOpts, 'playbookDefaults'> {
  const defaults = {
    ...(playbook.model !== undefined ? { model: playbook.model } : {}),
    ...(playbook.effort !== undefined ? { effort: playbook.effort } : {}),
    ...(playbook.account !== undefined ? { account: playbook.account } : {}),
    ...(playbook.chrome === true ? { chrome: true } : {}),
  };
  return Object.keys(defaults).length === 0 ? {} : { playbookDefaults: defaults };
}

/**
 * A short context note prepended to every playbook prompt so the coding agent
 * knows it is executing a playbook and where the definition lives. Without this
 * the agent has no way to tell it is running a playbook, and "modify this
 * playbook" would require blindly searching the playbook dirs.
 */
function playbookContextHeader(
  playbook: Pick<Playbook, 'name' | 'scope'>,
  filePath: string,
  otherTierCopies: readonly OtherTierCopy[] = [],
  defaultBranchDriftNote?: string,
): string {
  // The name is author-controlled and lands inside markdown emphasis next to a
  // code span. A backtick or newline in it would close the span early and let
  // the playbook forge the rest of the header — including the definition path
  // the agent is told to edit.
  const name = playbook.name.replace(/[`\r\n]/g, '');
  const driftSuffix = defaultBranchDriftNote
    ? ` ${defaultBranchDriftNote.replace(/[\r\n]/g, ' ')}`
    : '';
  return (
    `> _Kookr playbook context — you are executing the **${name}** playbook `
    + `(scope: ${playbook.scope}). Its definition file is at \`${filePath}\`. `
    + `If asked to modify this playbook, edit that file.${otherTierCopiesNote(otherTierCopies)}${driftSuffix}_`
  );
}

interface OtherTierCopy {
  scope: PlaybookScope;
  filePath: string;
}

/**
 * Issue #4142: a file of the same name in another tier is ignored without
 * notice, so an edit to it changes nothing for this task. Say so in the header
 * when that copy differs, so the agent does not edit or trust the wrong file.
 */
function otherTierCopiesNote(copies: readonly OtherTierCopy[]): string {
  if (copies.length === 0) return '';
  const list = copies.map((copy) => `\`${copy.filePath}\` (scope: ${copy.scope})`).join(', ');
  return ` Another tier holds a different copy of this playbook, which this task does not run: ${list}.`;
}

/**
 * Find copies of the same playbook file in the other two tiers whose content
 * differs from the one being launched. Read-only and best effort: any read
 * error drops that tier, so it can never fail a launch.
 */
async function differingCopiesInOtherTiers(
  playbookPath: string,
  scope: PlaybookScope,
  projectCwd: string,
  filePath: string,
  content: string,
): Promise<OtherTierCopy[]> {
  const copies: OtherTierCopy[] = [];
  for (const other of ['project', 'user', 'plugin'] as const) {
    if (other === scope) continue;
    try {
      const resolved = resolvePlaybookInScope(playbookPath, other, projectCwd);
      // Two tiers can share a directory (Kookr run from the home dir).
      if (!resolved || resolve(resolved.filePath) === resolve(filePath)) continue;
      if (await readFile(resolved.filePath, 'utf-8') !== content) {
        copies.push({ scope: other, filePath: resolved.filePath });
      }
    } catch {
      // Unreadable copy: nothing to report.
    }
  }
  return copies;
}

async function validatePlaybookLaunchCapabilities(
  playbook: ReturnType<typeof parsePlaybook>,
  parameterValues: Record<string, string>,
  effectiveCwd: string,
): Promise<void> {
  if (!playbook.parameters.some((parameter) => parameter.gatedBy === 'evolution-config')) {
    return;
  }
  const projectCwd = parameterValues.projectCwd?.trim() || effectiveCwd;
  const validation = await readEvolutionConfig(projectCwd);
  if (!validation.ok) {
    throw new Error(`Autonomous Evolution requires a valid .kookr/evolution/config.json. ${validation.error}`);
  }
}

function resolvePlaybooksDir(scope: PlaybookScope, projectCwd: string): string | undefined {
  switch (scope) {
    case 'project': return join(projectCwd, '.kookr', 'playbooks');
    case 'user':    return userPlaybooksDir();
    case 'plugin':  return pluginPlaybooksDir();
  }
}

export function normalizePlaybookLaunchInput(input: PreparePlaybookLaunchInput): NormalizedPlaybookLaunchInput {
  const legacyCwd = input.cwd?.trim();
  const rawSourceCwd = input.playbookSourceCwd?.trim() || legacyCwd;
  const rawTargetCwd = input.taskTargetCwd?.trim() || legacyCwd || rawSourceCwd;

  if (!rawSourceCwd) {
    throw new Error('playbookSourceCwd or cwd is required for playbook launches.');
  }
  if (!rawTargetCwd) {
    throw new Error('taskTargetCwd or cwd is required for playbook launches.');
  }

  const taskTargetCwdExplicit = input.taskTargetCwdExplicit
    ?? Boolean(input.taskTargetCwd?.trim());

  return {
    ...input,
    playbookSourceCwd: resolve(expandConfiguredCwd(rawSourceCwd)),
    taskTargetCwd: resolve(expandConfiguredCwd(rawTargetCwd)),
    taskTargetCwdExplicit,
  };
}

/**
 * #3644: render an omitted optional parameter that has no default as '' rather
 * than leaving a literal `{{name}}` in the prompt. The dashboard already sends
 * '' for every such parameter; CLI/API launches (`kookr spawn --param`) send
 * only the ones the caller named, and so can schedules created through the
 * API (#3862, `ScheduleValidator.resolveLaunch`). Used for interpolation only:
 * the recorded playbookParameterValues stay exactly what the caller sent.
 */
export function withBlankOptionalParameters(
  parameters: PlaybookParameter[],
  values: Record<string, string>,
): Record<string, string> {
  const filled = { ...values };
  for (const param of parameters) {
    if (!param.required && param.default === undefined && filled[param.name] === undefined) {
      filled[param.name] = '';
    }
  }
  return filled;
}

async function resolveParameterValuesFromLaunchContext(
  parameters: PlaybookParameter[],
  inputValues: Record<string, string>,
  cwd: string,
): Promise<Record<string, string>> {
  const values = { ...inputValues };
  let gitRemoteRepo: string | null | undefined;

  for (const param of parameters) {
    if (param.defaultFrom !== 'git-remote') continue;
    const currentValue = values[param.name]?.trim();
    if (currentValue) continue;

    gitRemoteRepo ??= await resolveGithubRepoFromCwd(cwd);
    if (gitRemoteRepo) {
      values[param.name] = gitRemoteRepo;
    }
  }

  return values;
}

async function resolveGithubRepoFromCwd(cwd: string): Promise<string | null> {
  const projectId = await getProjectId(cwd);
  if (!projectId.startsWith('github.com/')) return null;
  const displayName = projectDisplayName(projectId);
  return /^[^/\s]+\/[^/\s]+$/.test(displayName) ? displayName : null;
}

function projectIdFromTrackedProjectParam(
  playbook: ReturnType<typeof parsePlaybook>,
  parameterValues: Record<string, string>,
): string | undefined {
  for (const param of playbook.parameters) {
    if (param.source === 'tracked-projects') {
      const value = parameterValues[param.name];
      if (value) {
        return projectIdFromRepoSpecifier(value) ?? undefined;
      }
    }
  }
  return undefined;
}

/**
 * A project first tracked while it had no git remote is registered as
 * `local/<dirname>`. Once that same checkout gains a remote (or its remote
 * URL changes), `getProjectId` resolves it to the canonical hosted identity
 * (e.g. `github.com/owner/repo`), so a launch surface still holding the stale
 * `local/<dirname>` id would mismatch the target cwd and fail.
 *
 * This recognises exactly that safe upgrade: the requested id is the stale
 * local alias *of this very checkout* (`local/<basename(effectiveCwd)>`, which
 * is precisely what `getProjectId` would have returned for a remote-less cwd)
 * and the target id is a concrete hosted identity. Any other divergence is a
 * genuine cross-project mismatch and is still rejected.
 */
function isStaleLocalAliasOfCwd(
  requestedProjectId: string,
  targetProjectId: string,
  effectiveCwd: string,
): boolean {
  if (!effectiveCwd) return false;
  if (targetProjectId.startsWith('local/')) return false;
  return requestedProjectId === `local/${basename(effectiveCwd)}`;
}

function normalizeRequestedProjectId(projectId: string | undefined): string | undefined {
  const trimmed = projectId?.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('local/')) return trimmed;
  return projectIdFromRepoSpecifier(trimmed) ?? trimmed.toLowerCase();
}
