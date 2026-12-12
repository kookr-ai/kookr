import type { Hono } from 'hono';
import type { KookrSettings } from '../../core/settings-store.js';
import type { LaunchServiceDeps } from '../launch-service.js';
import type { SettingsMutationDeps } from '../settings-service.js';
import { createSnapshotMessage } from '../use-cases/get-snapshot.js';
import { validateSettingsWithWarnings } from '../../core/settings-store.js';
import { ACTOR_HEADER, resolveLifecycleActor } from '../actor-attribution.js';
import {
  appendSettingsMutationAudit,
  buildSettingsMutationAuditRow,
} from '../../core/settings-mutation-audit.js';
import { resolveSafeModeStatus } from '../../core/automation-kill-switch.js';
import { advertisedAgentTypes } from '../../core/agent-types.js';
import { runSettingsExclusive } from '../settings-exclusive.js';
import { fromDashboard, NOT_FROM_DASHBOARD } from './lucy-standing-orders-routes.js';
import { DEFAULT_LUCY_AUTONOMY } from '../../shared/contracts/lucy-launch.js';

/**
 * Narrow dependency contract for the settings routes (issue #1463). Reuses the
 * settings-mutation collaborators the `PUT` audit/broadcast sequence shares with
 * {@link applyDefaultAgentUpdate}, widens `settings` with the read-only getters
 * the `GET` route needs, and adds only the adapter registry the `PUT` broadcast
 * consults to advertise available agents — never the whole `RouteDeps`. The full
 * `RouteDeps` stays assignable to this, so composition wiring passes it unchanged.
 */
export interface SettingsRouteDeps extends Omit<SettingsMutationDeps, 'settings'> {
  settings?: {
    get: () => KookrSettings;
    update: (settings: KookrSettings) => Promise<string[]>;
    getLoadedFromDefaults: () => boolean;
    getLoadWarnings?: () => string[];
    /** Issue #2085: load failure that forced fail-closed SAFE MODE. */
    getLoadError?: () => string | undefined;
  };
  /** Issue #3924: where operator alerts go, shown in Settings → Notifications & Alerts. */
  getAlertDestination?: () =>
    import('../../observability/signal-delivery/config.js').AlertDestination;
  /** Adapter registry consulted for advertised-agent filtering in the PUT broadcast. */
  launchServiceDeps?: {
    adapterRegistry: Pick<LaunchServiceDeps['adapterRegistry'], 'getTypes'>;
  };
}

export function registerSettingsRoutes(app: Hono, deps: SettingsRouteDeps): void {
  app.get('/api/settings', (c) => {
    if (!deps.settings) return c.json({ error: 'Settings not configured' }, 500);
    return c.json({
      ...deps.settings.get(),
      loadedFromDefaults: deps.settings.getLoadedFromDefaults(),
      warnings: deps.settings.getLoadWarnings?.() ?? [],
      ...(deps.getAlertDestination ? { alertDestination: deps.getAlertDestination() } : {}),
    });
  });

  app.put('/api/settings', async (c) => {
    if (!deps.settings) return c.json({ error: 'Settings not configured' }, 500);
    try {
      const body = await c.req.json() as Record<string, unknown>;
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return c.json({ error: 'Body must be a JSON object' }, 400);
      }

      const settingsStore = deps.settings;
      const { settings: validatedBody, warnings: validationWarnings } = validateSettingsWithWarnings(body);
      // Taking turns with the one-kind mute: the saved muted list is read and the settings written without
      // another change landing in between.
      const { prev, updateWarnings, refusedAutonomy } = await runSettingsExclusive(settingsStore, async () => {
        const saved = settingsStore.get();
        // How much Lucy may do on her own is changed from the dashboard in a browser. A request without browser
        // headers (a plain `curl`, which an agent steered by a task's text could run) may not change it.
        if ((validatedBody.lucyAutonomy ?? DEFAULT_LUCY_AUTONOMY) !== (saved.lucyAutonomy ?? DEFAULT_LUCY_AUTONOMY) && !fromDashboard(c)) {
          return { prev: saved, updateWarnings: [] as string[], refusedAutonomy: true };
        }
        // The muted kinds of Lucy's own lines belong to `POST /api/lucy/says-mute`. A whole-settings body
        // from a dialog opened before a mute was pressed must not undo it, so the saved list always stays.
        const { lucySaysMutedKinds: _fromBody, ...rest } = validatedBody;
        const validated: KookrSettings = { ...rest, ...(saved.lucySaysMutedKinds ? { lucySaysMutedKinds: saved.lucySaysMutedKinds } : {}) };
        return { prev: saved, updateWarnings: await settingsStore.update(validated), refusedAutonomy: false };
      });
      if (refusedAutonomy) {
        return c.json({ ...NOT_FROM_DASHBOARD, message: 'How much Lucy may do on her own is changed from the dashboard in a browser.' }, 403);
      }
      const warnings = [...validationWarnings, ...updateWarnings];

      // Durable settings-mutation audit (issue #1710). Best-effort; never
      // blocks the commit. Actor from X-Kookr-Actor when present.
      const actor = resolveLifecycleActor('api', c.req.header(ACTOR_HEADER));
      const auditRow = buildSettingsMutationAuditRow({
        previous: prev as unknown as Record<string, unknown>,
        next: deps.settings.get() as unknown as Record<string, unknown>,
        actor: { source: 'api', actorId: actor.actorId },
      });
      await appendSettingsMutationAudit(deps.auditLogPath, auditRow);

      // Pass the live deps so the snapshot carries maxActiveTasks (and sttUrl,
      // activityMetaProvider, etc.) — without these the broadcast would emit a
      // partial payload and the frontend would have to fall back on stickiness.
      const committed = deps.settings.get();
      deps.broadcastToAll(createSnapshotMessage({
        monitor: deps.monitor,
        serverCwd: deps.serverCwd,
        sttUrl: deps.sttUrl,
        activityMetaProvider: deps.hookIngestion,
        getMaxActiveTasks: deps.getMaxActiveTasks,
        relationTaskStore: deps.taskStore,
        availableAgentTypes: advertisedAgentTypes(
          deps.launchServiceDeps?.adapterRegistry.getTypes() ?? [],
          committed.blacklistedAgentTypes,
        ),
        defaultAgentType: committed.defaultAgentType,
        safeMode: resolveSafeModeStatus({
          automationKillSwitch: committed.automationKillSwitch,
          safeModeSince: committed.safeModeSince,
          loadError: deps.settings?.getLoadError?.(),
        }),
      }));
      // Return what the server actually committed, not `validated`: the update
      // path overrides server-managed fields (e.g. roundRobinIndex) that the
      // client's body cannot authoritatively set.
      return c.json({
        ...deps.settings.get(),
        warnings,
        // Same read-only field as GET (issue #3924): the dialog replaces its
        // state with this body, so leaving it out would drop the alerts row.
        ...(deps.getAlertDestination ? { alertDestination: deps.getAlertDestination() } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 500);
    }
  });
}
