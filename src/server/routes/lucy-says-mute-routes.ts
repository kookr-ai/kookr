/**
 * POST /api/lucy/says-mute: "Less like this" on one of the lines Lucy writes on her own (issue #4183).
 * Body `{ kind, muted }` adds or removes one kind of `lucySaysMutedKinds`; the answer is the whole
 * list now. The change is made here, one kind at a time and in turn with every other settings change, so two
 * dashboards pressing at once cannot overwrite each other's choice the way a whole-settings write
 * would. Lucy's model has no tool for it. Owner only, like every `/api` route: a viewer is refused
 * before it gets here.
 */
import type { Hono } from 'hono';
import type { KookrSettings } from '../../core/settings-store.js';
import { runSettingsExclusive } from '../settings-exclusive.js';
import {
  isLucySaysMutableKind,
  LUCY_SAYS_MUTABLE_KINDS,
  type LucySaysMuteResponse,
  type LucySaysMutableKind,
} from '../../shared/contracts/lucy-says.js';

export interface LucySaysMuteRouteDeps {
  settings?: {
    get: () => KookrSettings;
    update: (settings: KookrSettings) => Promise<string[]>;
  };
}

export function registerLucySaysMuteRoutes(app: Hono, deps: LucySaysMuteRouteDeps): void {
  app.post('/api/lucy/says-mute', async (c) => {
    if (!deps.settings) return c.json({ error: 'Settings not configured' }, 500);
    const body = await c.req.json().catch(() => undefined) as { kind?: unknown; muted?: unknown } | undefined;
    if (!body || !isLucySaysMutableKind(body.kind) || typeof body.muted !== 'boolean') {
      return c.json({ error: 'invalid_body', message: `Body must be { kind: ${LUCY_SAYS_MUTABLE_KINDS.join(' | ')}, muted: boolean }.` }, 400);
    }
    const { kind, muted } = body as { kind: LucySaysMutableKind; muted: boolean };
    const settings = deps.settings;
    // Takes turns with every other settings change, so each reads the list after the one before it was saved.
    const run = runSettingsExclusive(settings, async () => {
      const current = settings.get();
      const kinds = new Set(current.lucySaysMutedKinds ?? []);
      if (muted) kinds.add(kind);
      else kinds.delete(kind);
      const { lucySaysMutedKinds: _old, ...rest } = current;
      await settings.update({ ...rest, ...(kinds.size > 0 ? { lucySaysMutedKinds: [...kinds] } : {}) });
      return settings.get().lucySaysMutedKinds ?? [];
    });
    try {
      const response: LucySaysMuteResponse = { mutedKinds: await run };
      return c.json(response);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });
}
