/**
 * Wiring for the Layer-4 auto-update runner (RFC Layer 4). Builds a fully-wired
 * {@link AutoUpdateService} from the common route/server deps, reusing the P1
 * seams (CLI, settings store, registry) and the shared `PluginMutationService`
 * lock so the runner, the plugin routes, and the spawn gate all serialize
 * through ONE lock. Used by both the HTTP routes and the background sweep in
 * `index.ts`, so they share identical construction.
 */
import { homedir } from 'node:os';
import type { DeployRouteDeps } from '../routes/shared.js';
import { resolveToolkitAvailable } from '../routes/deploy-routes.js';
import { PluginMutationService } from './mutation-service.js';
import { ClaudePluginCli, execFilePluginCliRunner } from './cli.js';
import { ClaudeSettingsStore, defaultScopeFiles } from '../../core/claude-settings/settings-store.js';
import { ConfigEpochStore } from './config-epoch.js';
import { readInstalledPlugins, selectedInstalledVersions } from './registry.js';
import { AutoUpdateStore } from './auto-update-store.js';
import { AutoUpdateAuditStore } from './auto-update-audit-store.js';
import { createAutoUpdateOps } from './auto-update-ops.js';
import { autoUpdateApplyEnabled } from './auto-update-flags.js';
import { AutoUpdateService } from './auto-update-service.js';
import type { TaskStore } from '../../core/tasks.js';
import type { IdlePredicateTaskView } from '../../core/plugin-auto-update/idle-predicate.js';

/** Deps the auto-update wiring needs: the deploy/plugin deps plus task access for the idle predicate. */
export interface AutoUpdateWiringDeps extends DeployRouteDeps {
  taskStore: Pick<TaskStore, 'viewLiveTasks'>;
}

const gitEnv = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined };

/** Build a fully-wired AutoUpdateService. Also returns the current fleet plugin ids for the surface. */
export async function buildAutoUpdateService(
  deps: AutoUpdateWiringDeps,
): Promise<{ service: AutoUpdateService; fleetPluginIds: () => Promise<string[]> }> {
  const hookHomeDir = deps.hookHomeDir ?? homedir();
  const dataDir = deps.kookrDir ?? deps.serverCwd;
  const bin = deps.pluginUpdateBin ?? process.env.KOOKR_AGENT_BIN ?? 'claude';

  const cli = new ClaudePluginCli(execFilePluginCliRunner(bin, { ...gitEnv, HOME: hookHomeDir }));
  const settings = new ClaudeSettingsStore(defaultScopeFiles(deps.serverCwd, hookHomeDir));
  const configEpochStore = new ConfigEpochStore(dataDir);
  const store = new AutoUpdateStore(dataDir);
  const audit = new AutoUpdateAuditStore(dataDir);
  const mutation = deps.pluginMutationService ?? new PluginMutationService();
  const toolkitAvailable = await resolveToolkitAvailable(deps);

  const ops = createAutoUpdateOps({
    cli,
    settings,
    configEpochStore,
    homeDir: hookHomeDir,
    dataDir,
    toolkitAvailable,
  });

  const getTasks = (): IdlePredicateTaskView[] =>
    deps.taskStore.viewLiveTasks().map((t) => ({ id: t.id, isTerminal: false, loadout: t.loadout, agentType: t.agentType }));

  // Registry file read (sub-millisecond), not `claude plugin list` (~3 s), so
  // the observe pass can run inside the lock without stalling spawns.
  const readInstalledVersions = async (): Promise<Map<string, string | null>> =>
    selectedInstalledVersions(await readInstalledPlugins(hookHomeDir));

  const service = new AutoUpdateService({
    store,
    audit,
    mutation,
    settings,
    ops,
    getTasks,
    readInstalledVersions,
    applyEnabled: autoUpdateApplyEnabled(),
    ...(deps.pluginFleet ? { onExternalChanges: (changes) => deps.pluginFleet!.onExternalChanges(changes) } : {}),
  });

  const fleetPluginIds = async (): Promise<string[]> => {
    const [installed, data] = await Promise.all([
      readInstalledPlugins(hookHomeDir),
      store.read(),
    ]);
    const ids = new Set<string>(installed.keys());
    for (const id of Object.keys(data.policies)) ids.add(id);
    for (const id of Object.keys(data.banners)) ids.add(id);
    for (const id of Object.keys(data.snapshots)) ids.add(id);
    return [...ids].sort();
  };

  return { service, fleetPluginIds };
}
