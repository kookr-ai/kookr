/**
 * The monthly wisdom review (issue #4316, slice M4).
 *
 *  - `GET  /api/wisdom-review`         the state of the latest review, the skip streak and the pause
 *                                      flag. Counts and dates only: no claim, no entry.
 *  - `POST /api/wisdom-review/start`   `{ dryRun?: boolean }`: create this month's review and send
 *                                      it, or report why not. Supervisor-gated like other routes
 *                                      that message the operator.
 *
 * Deliberately no route that records a rating or a submission, so an agent
 * cannot rate the operator's blind review over HTTP. The operator rates on
 * Telegram, or in the dashboard through the owner's socket
 * (`wisdomReviewRate` / `wisdomReviewSubmit`), like `kookr ask` answers.
 */
import type { Context, Hono } from 'hono';

import { SUPERVISOR_AUTH_HEADER } from '../../shared/contracts/supervisor-actions.js';
import { isAuthorizedSupervisorRequest } from '../supervisor-auth.js';
import type { WisdomReviewService } from '../wisdom-review/review-service.js';

export interface WisdomReviewRouteDeps {
  service?: Pick<WisdomReviewService, 'status' | 'start'>;
}

function unauthorized(c: Context) {
  c.header('WWW-Authenticate', 'Bearer');
  return c.json({ error: 'supervisor-unauthorized' }, 401);
}

export function registerWisdomReviewRoutes(app: Hono, deps: WisdomReviewRouteDeps): void {
  const off = (c: Context) => c.json({ error: 'the wisdom review is switched off on this server (KOOKR_WISDOM_REVIEW=0)', code: 'disabled' }, 503);

  app.get('/api/wisdom-review', async (c) => {
    if (!deps.service) return off(c);
    return c.json(await deps.service.status());
  });

  app.post('/api/wisdom-review/start', async (c) => {
    if (!isAuthorizedSupervisorRequest(c.req.header(SUPERVISOR_AUTH_HEADER))) return unauthorized(c);
    if (!deps.service) return off(c);
    const body = await c.req.json().catch(() => ({})) as { dryRun?: unknown } | undefined;
    if (body?.dryRun !== undefined && typeof body.dryRun !== 'boolean') return c.json({ error: 'dryRun must be a boolean' }, 400);
    return c.json(await deps.service.start({ dryRun: body?.dryRun === true }));
  });
}
