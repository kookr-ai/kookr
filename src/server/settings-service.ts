/**
 * Shared settings-mutation helper (RFC: rfc-cross-agent-task-migration).
 *
 * The `PUT /api/settings` route owns the canonical validate → update → audit →
 * broadcast sequence for a whole-settings change. Cross-agent migration's "set
 * as default" toggle is a server-side (non-route) caller that needs the SAME
 * sequence for the single `defaultAgentType` field — calling `settings.update()`
 * directly would skip the audit trail and the snapshot broadcast. This helper
 * reproduces that sequence for the migrate path. (The `PUT /api/settings` route
 * keeps its own inline sequence, since it validates the entire settings object,
 * not just this field; a future refactor could route its default-agent write
 * through here too.)
 */

import type { AgentType } from '../shared/contracts/agent-types.js';
import type { Monitor } from '../core/monitor.js';
import type { TaskStore } from '../core/tasks.js';
import type { HookIngestion } from './hook-ingestion.js';
import type { ServerMessage } from '../shared/contracts/messages.js';
import type { KookrSettings } from '../core/settings-store.js';
import { createSnapshotMessage } from './use-cases/get-snapshot.js';
import { validateSettingsWithWarnings } from '../core/settings-store.js';
import { resolveLifecycleActor } from './actor-attribution.js';
import {
  appendSettingsMutationAudit,
  buildSettingsMutationAuditRow,
} from '../core/settings-mutation-audit.js';
import { resolveSafeModeStatus } from '../core/automation-kill-switch.js';
import { runSettingsExclusive } from './settings-exclusive.js';

/**
 * Narrow dependency contract for the shared settings-mutation helper (issue
 * #1463). Names ONLY the nine collaborators {@link applyDefaultAgentUpdate}
 * reads, instead of the whole `RouteDeps`. A future route split cannot silently
 * drop settings persistence, audit attribution, or the snapshot broadcast
 * without the type checker flagging it here. The full `RouteDeps` remains
 * assignable to this contract, so composition wiring passes it unchanged.
 */
export interface SettingsMutationDeps {
  /** Settings store. Absent ⇒ the update reports `settings_not_configured`. */
  settings?: {
    get: () => KookrSettings;
    update: (settings: KookrSettings) => Promise<string[]>;
    /** Issue #2085: load failure that forced fail-closed SAFE MODE. */
    getLoadError?: () => string | undefined;
  };
  /** Shared `audit.jsonl` path (issue #1710). Absent ⇒ the audit row is skipped. */
  auditLogPath?: string;
  broadcastToAll: (msg: ServerMessage) => void;
  monitor: Pick<Monitor, 'getSnapshot'> &
    Partial<Pick<Monitor, 'getTaskSnapshot' | 'getTaskSnapshotReadonly'>>;
  serverCwd: string;
  sttUrl?: string;
  /** Activity-meta provider carried into the snapshot broadcast. */
  hookIngestion?: Pick<HookIngestion, 'getActivityMeta'>;
  getMaxActiveTasks?: () => number;
  /** Relation store carried into the snapshot broadcast. */
  taskStore: Pick<TaskStore, 'listRelations' | 'getPendingSignal'> &
    Partial<Pick<TaskStore, 'getTask'>>;
}

export interface DefaultAgentUpdateResult {
  updated: boolean;
  reason?: string;
}

/**
 * Persist `agent` as the new default agent through the full settings path
 * (validated, audited, broadcast). Merges onto current settings so unrelated
 * fields are preserved; server-managed fields (e.g. `roundRobinIndex`) are kept
 * by `settings.update()`. Returns `{ updated: false, reason }` when settings are
 * not configured.
 */
export async function applyDefaultAgentUpdate(
  deps: SettingsMutationDeps,
  agent: AgentType,
  actorHeader?: string,
): Promise<DefaultAgentUpdateResult> {
  if (!deps.settings) return { updated: false, reason: 'settings_not_configured' };

  const settingsStore = deps.settings;
  // Serialize read-modify-write with other settings writers keyed by the shared
  // settings object (issue #4523) so overlapping updates cannot clobber each
  // other's fields or short-circuit against a stale snapshot.
  const result = await runSettingsExclusive(settingsStore, async () => {
    const prev = settingsStore.get();
    if (prev.defaultAgentType === agent) {
      return { changed: false as const, prev, committed: prev };
    }

    const { settings: validated } = validateSettingsWithWarnings({
      ...(prev as unknown as Record<string, unknown>),
      defaultAgentType: agent,
    });
    await settingsStore.update(validated);
    return { changed: true as const, prev, committed: settingsStore.get() };
  });
  if (!result.changed) return { updated: true };

  // Durable settings-mutation audit (issue #1710). Best-effort.
  const actor = resolveLifecycleActor('api', actorHeader);
  const auditRow = buildSettingsMutationAuditRow({
    previous: result.prev as unknown as Record<string, unknown>,
    next: result.committed as unknown as Record<string, unknown>,
    actor: { source: 'api', actorId: actor.actorId },
  });
  await appendSettingsMutationAudit(deps.auditLogPath, auditRow);

  const committed = settingsStore.get();
  deps.broadcastToAll(
    createSnapshotMessage({
      monitor: deps.monitor,
      serverCwd: deps.serverCwd,
      sttUrl: deps.sttUrl,
      activityMetaProvider: deps.hookIngestion,
      getMaxActiveTasks: deps.getMaxActiveTasks,
      relationTaskStore: deps.taskStore,
      safeMode: resolveSafeModeStatus({
        automationKillSwitch: committed.automationKillSwitch,
        safeModeSince: committed.safeModeSince,
        loadError: settingsStore.getLoadError?.(),
      }),
    }),
  );
  // Confirm the committed value actually took (validation could normalize it).
  return { updated: result.committed.defaultAgentType === agent };
}
