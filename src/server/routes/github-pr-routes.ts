/**
 * Owner-only dashboard endpoint to close a GitHub pull request safely via `gh`
 * (`POST /api/github/pr/close`).
 *
 * Intentionally exposes close only — never raw `gh pr merge`, which Kookr's
 * worktree guardrails forbid as an unreviewed self-merge path.
 *
 * Safety invariants:
 * - Owner-only (absent from `VIEWER_ALLOWED_ROUTES`) + `fromDashboard(c)`.
 * - Strictly validated `owner`/`repo`/`number`/`idempotencyKey`.
 * - Idempotency key is reserved in `GuardedEventsStore` before spawning `gh`,
 *   so duplicate or concurrent retries never run `gh` twice.
 * - Executes `gh` via argv array (`execFile`, no shell) with a 30s timeout and
 *   `--comment=<reason>` so a reason starting with `-` cannot parse as a flag.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Hono } from 'hono';
import { z } from 'zod';
import { scrubIncidentText } from '../../shared/contracts/runtime-breakers.js';
import { MAX_GUARDED_KEY_CHARS, type GuardedEventsStore } from '../guarded-events-store.js';
import { fromDashboard } from './lucy-standing-orders-routes.js';

const execFileAsync = promisify(execFile);
const GH_CLOSE_TIMEOUT_MS = 30_000;

export type ExecGhFn = (
  args: string[],
  options: { timeout: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface GitHubPrRouteDeps {
  guardedEventsStore?: GuardedEventsStore;
  /** Test seam replacing the `gh` subprocess call. */
  execGh?: ExecGhFn;
}

const NOT_FROM_DASHBOARD_PR_CLOSE = {
  error: 'dashboard_only',
  message: 'Pull requests are closed from the dashboard in a browser.',
};

const SAFE_SLUG_SCHEMA = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9._][A-Za-z0-9._-]*$/, 'Must start with an alphanumeric, dot, or underscore and contain only letters, digits, dots, underscores, or hyphens')
  .refine((value) => value !== '.' && value !== '..', 'Invalid repository path segment');

const CLOSE_PR_SCHEMA = z.object({
  owner: SAFE_SLUG_SCHEMA,
  repo: SAFE_SLUG_SCHEMA,
  number: z.number().int().positive(),
  idempotencyKey: z.string().trim().min(1).max(MAX_GUARDED_KEY_CHARS),
  reason: z.string().trim().max(2000).optional(),
});

const defaultExecGh: ExecGhFn = (args, options) =>
  execFileAsync('gh', args, { timeout: options.timeout, encoding: 'utf8' });

function extractExecErrorMessage(err: unknown): string {
  if (err && typeof err === 'object') {
    const stderr = 'stderr' in err && typeof (err as { stderr?: unknown }).stderr === 'string'
      ? (err as { stderr: string }).stderr.trim()
      : '';
    if (stderr) return scrubIncidentText(stderr).replace(/\s+/g, ' ').slice(0, 300);
  }
  if (err instanceof Error && err.message) {
    return scrubIncidentText(err.message).replace(/\s+/g, ' ').slice(0, 300);
  }
  return 'gh pr close failed';
}

export function registerGitHubPrRoutes(app: Hono, deps: GitHubPrRouteDeps): void {
  const execGh = deps.execGh ?? defaultExecGh;
  const inFlightKeys = new Set<string>();

  app.post('/api/github/pr/close', async (c) => {
    if (!deps.guardedEventsStore) {
      return c.json({ error: 'guarded_events_unavailable' }, 404);
    }
    if (!fromDashboard(c)) {
      return c.json(NOT_FROM_DASHBOARD_PR_CLOSE, 403);
    }
    const raw = await c.req.json().catch(() => null);
    const parsed = CLOSE_PR_SCHEMA.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: 'invalid_body', message: 'Invalid PR close request.', issues: parsed.error.issues }, 400);
    }

    const { owner, repo, number, idempotencyKey, reason } = parsed.data;
    const repoFull = `${owner}/${repo}`;

    // Guard concurrent retries synchronously before any await so two parallel
    // requests with the same key (including a client-held event) never run gh twice.
    if (inFlightKeys.has(idempotencyKey)) {
      const existing = deps.guardedEventsStore.findByIdOrKey(idempotencyKey);
      return c.json({
        ok: existing?.state === 'committed',
        event: existing ?? null,
        duplicate: true,
      });
    }
    inFlightKeys.add(idempotencyKey);

    try {
      const reserved = await deps.guardedEventsStore.append({
        idempotencyKey,
        source: 'pr',
        actor: 'operator',
        state: 'pending',
        summary: `Closing ${repoFull} #${number}`,
        details: { owner, repo, number },
      });

      let eventId = reserved.event.eventId;
      let activeEvent = reserved.event;

      if (reserved.duplicate) {
        // UnifiedInboxView persists a client-held `source: 'pr', state: 'held'` event
        // during the 5s undo countdown before calling this endpoint with the same key.
        // Promote that single held event to 'pending' and proceed; every other state
        // returns immediately without re-running `gh`.
        if (reserved.event.source !== 'pr' || reserved.event.state !== 'held') {
          return c.json({
            ok: reserved.event.state === 'committed',
            event: reserved.event,
            duplicate: true,
          });
        }
        const promoted = await deps.guardedEventsStore.update(reserved.event.eventId, {
          state: 'pending',
          summary: `Closing ${repoFull} #${number}`,
        });
        if (!promoted.ok) {
          return c.json({
            ok: false,
            event: reserved.event,
            duplicate: true,
          });
        }
        eventId = promoted.event.eventId;
        activeEvent = promoted.event;
      }

      const args = ['pr', 'close', String(number), `--repo=${repoFull}`];
      if (reason) {
        args.push(`--comment=${reason}`);
      }

      try {
        await execGh(args, { timeout: GH_CLOSE_TIMEOUT_MS });
        const updated = await deps.guardedEventsStore.update(eventId, {
          state: 'committed',
          summary: `Closed ${repoFull} #${number}`,
        });
        return c.json({
          ok: true,
          event: updated.ok ? updated.event : { ...activeEvent, state: 'committed' as const },
          duplicate: false,
        });
      } catch (err) {
        const errorText = extractExecErrorMessage(err);
        const updated = await deps.guardedEventsStore.update(eventId, {
          state: 'failed',
          summary: `Failed to close ${repoFull} #${number}: ${errorText}`,
        });
        return c.json({
          ok: false,
          error: errorText,
          event: updated.ok ? updated.event : { ...activeEvent, state: 'failed' as const },
          duplicate: false,
        }, 502);
      }
    } finally {
      inFlightKeys.delete(idempotencyKey);
    }
  });
}
