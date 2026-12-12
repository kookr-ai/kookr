/**
 * GET /api/lucy/briefing: what Lucy writes to the operator when they open her panel or come back
 * to the dashboard. A few sentences on what waits on them, up to three follow-up requests to
 * press, and a signature the panel uses to avoid repeating itself.
 *
 * With `since` and `awayMs` in the query (the operator coming back), it starts with what happened
 * meanwhile: tasks finished and failed, pull requests merged, chains ended, and what the ended tasks cost.
 *
 * No model is called: the text comes from Kookr's own records and fixed sentence patterns
 * (`core/lucy-operator/operator-briefing.ts`). The route follows the operator conversation's
 * switch all the same, because the follow-up requests are typed turns of that conversation:
 * 404 when it is off, 503 when it is switched on but cannot run. Owner only, like every `/api` route.
 */
import type { Hono } from 'hono';
import { buildOperatorBriefing, type OperatorAwayWindow, type OperatorBriefingInput } from '../../core/lucy-operator/operator-briefing.js';
import type { LucyBriefingResponse } from '../../shared/contracts/lucy-briefing.js';
import type { LucyOperatorRouteDeps } from './lucy-operator-routes.js';

export interface LucyBriefingRouteDeps {
  /** The same value the turn route is given: absent when the conversation is off, without a `service` when it cannot run. */
  lucyOperator?: LucyOperatorRouteDeps['lucyOperator'];
  /**
   * The tasks, why they wait and the questions, read fresh on every request. Absent in route-only
   * harnesses: 404. Given the time away when the request carries one, so it can count what happened in it.
   */
  getInput?: (away?: Pick<OperatorAwayWindow, 'sinceMs' | 'awayMs'>) => OperatorBriefingInput;
  now?: () => number;
}

/** The longest time away that is looked at; a longer one is asked about as this. */
const MAX_AWAY_MS = 7 * 24 * 60 * 60_000;

/** The time away from the query, or undefined when it is missing, not numbers, or not a time in the past. */
function readAway(since: string | undefined, awayMs: string | undefined, nowMs: number): { sinceMs: number; awayMs: number } | undefined {
  if (since === undefined || awayMs === undefined) return undefined;
  const sinceMs = Number(since);
  const away = Number(awayMs);
  if (!Number.isFinite(sinceMs) || !Number.isFinite(away) || away <= 0 || sinceMs > nowMs) return undefined;
  return { sinceMs: Math.max(sinceMs, nowMs - MAX_AWAY_MS), awayMs: Math.min(away, MAX_AWAY_MS) };
}

export function registerLucyBriefingRoutes(app: Hono, deps: LucyBriefingRouteDeps): void {
  // The path is written out (it is `LUCY_BRIEFING_PATH`): the route-documentation check resolves path
  // constants only inside `src/server`, so a constant from `shared/contracts` would go unchecked.
  app.get('/api/lucy/briefing', (c) => {
    if (!deps.lucyOperator || !deps.getInput) {
      return c.json({ error: 'lucy_operator_disabled', message: 'Lucy\'s conversation is off on this server, so she gives no briefing.' }, 404);
    }
    if (!deps.lucyOperator.service) {
      return c.json({ error: 'lucy_operator_unavailable', message: deps.lucyOperator.unavailableReason ?? 'Lucy\'s conversation is not available on this server.' }, 503);
    }
    const at = deps.now?.() ?? Date.now();
    const away = readAway(c.req.query('since'), c.req.query('awayMs'), at);
    const response: LucyBriefingResponse = { ...buildOperatorBriefing(deps.getInput(away), at), at };
    c.header('Cache-Control', 'no-store');
    return c.json(response);
  });
}
