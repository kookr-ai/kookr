import type { Hono } from 'hono';
import type {
  OpenArtifactsActionError,
  OpenArtifactsActionResult,
  OpenArtifactsStatus,
} from '../../shared/contracts/open-artifacts.js';
import {
  OpenArtifactsBusyError,
  OpenArtifactsCommandError,
  OpenArtifactsService,
  OpenArtifactsValidationError,
  parseOpenArtifactsActionRequest,
} from '../open-artifacts-service.js';

export interface OpenArtifactsRouteDeps {
  openArtifactsService?: OpenArtifactsService;
}

/**
 * Owner-only routes for the Open Artifacts detection and setup wizard.
 * Not allow-listed in `viewer-data-policy.ts`, so read-only viewers are denied
 * automatically by `createApiAuthMiddleware`.
 */
export function registerOpenArtifactsRoutes(
  app: Hono,
  deps: OpenArtifactsRouteDeps = {},
): void {
  const service = deps.openArtifactsService ?? new OpenArtifactsService();

  app.get('/api/open-artifacts/status', async (c) => {
    const status: OpenArtifactsStatus = await service.detectStatus();
    return c.json<OpenArtifactsStatus>(status);
  });

  app.post('/api/open-artifacts/action', async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json<OpenArtifactsActionError>({ error: 'Invalid JSON body.' }, 400);
    }

    let req;
    try {
      req = parseOpenArtifactsActionRequest(rawBody);
    } catch (err) {
      if (err instanceof OpenArtifactsValidationError) {
        return c.json<OpenArtifactsActionError>({ error: err.message }, 400);
      }
      throw err;
    }

    try {
      const result: OpenArtifactsActionResult = await service.runAction(req);
      return c.json<OpenArtifactsActionResult>(result, 200);
    } catch (err) {
      if (err instanceof OpenArtifactsBusyError) {
        return c.json<OpenArtifactsActionError>({ error: err.message }, 409);
      }
      if (err instanceof OpenArtifactsCommandError) {
        const latest = await service.detectStatus().catch(() => undefined);
        return c.json<OpenArtifactsActionError>(
          {
            error: err.message,
            manualCommands: err.manualCommands,
            ...(latest ? { openArtifacts: latest } : {}),
          },
          500,
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      return c.json<OpenArtifactsActionError>({ error: message }, 500);
    }
  });
}
