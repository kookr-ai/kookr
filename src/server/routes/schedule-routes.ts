import type { Hono } from "hono";
import { normalizeAgentSelection } from "../../core/agent-types.js";
import { isModelTier } from "../../shared/contracts/model-tier.js";
import {
  normalizeScheduleLoopConfig,
  ScheduleValidationError,
  type CreateScheduleInput,
  type ScheduleLoopConfig,
  type UpdateScheduleDefinitionInput,
} from "../../core/schedule.js";
import type { PlaybookScope } from "../../core/playbook.js";
import { assessScheduleYield, LOW_YIELD_HINT, type ScheduleRollup } from "../../core/schedule-rollup.js";
import type { RouteDeps } from "./shared.js";
import { parseJsonObject } from "./shared.js";
import { fromDashboard } from "./lucy-standing-orders-routes.js";

function fieldErrorsFrom(err: unknown): Record<string, string> | undefined {
  if (err instanceof Error && "fieldErrors" in err) {
    return (err as { fieldErrors?: Record<string, string> }).fieldErrors;
  }
  return undefined;
}

/**
 * Coerce a PATCH/POST `loop` body field (issue #2193 gap 2). Objects normalize
 * via {@link normalizeScheduleLoopConfig} (empty `{}` is meaningful). Anything
 * else — string, number, array — rejects with a fieldError so callers never
 * get a silent drop.
 */
function parseScheduleLoopField(raw: unknown, fieldName: string): ScheduleLoopConfig {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ScheduleValidationError("Invalid schedule definition", {
      [fieldName]:
        fieldName === "loop"
          ? "Must be an object (use {} to arm loop-on-fire) or null to clear"
          : "Must be an object (use {} to arm loop-on-fire)",
    });
  }
  // Presence alone arms a loop; malformed nested fields are dropped by normalize.
  return normalizeScheduleLoopConfig(raw) ?? {};
}

type ScheduleRunErrorCode = "capacity" | "draining" | "previous_run_active" | "archived" | "validation";

function scheduleRunErrorResponse(error: string): { code: ScheduleRunErrorCode; status: 400 | 409 | 503 } {
  switch (error) {
    case "Max active tasks reached":
      return { code: "capacity", status: 409 };
    // An archived schedule is retired (issue #2981): a manual Run Now is a
    // state conflict, not a validation error — un-archive it first.
    case "Schedule is archived":
      return { code: "archived", status: 409 };
    case "Server draining":
    case "Server is draining; not accepting new task launches":
    case "Server is redeploying; not accepting new task launches":
      return { code: "draining", status: 503 };
    case "Previous run still active":
      return { code: "previous_run_active", status: 409 };
    default:
      return { code: "validation", status: 400 };
  }
}

/**
 * Decorate a rollup with its read-time low-yield verdict (issue #4187). The
 * flag is derived here, never stored, and nothing in the scheduler reads it.
 */
function withYield(rollup: ScheduleRollup): ScheduleRollup & { lowYield: boolean; lowYieldHint?: string } {
  const { lowYield } = assessScheduleYield(rollup);
  return { ...rollup, lowYield, ...(lowYield ? { lowYieldHint: LOW_YIELD_HINT } : {}) };
}

export function registerScheduleRoutes(app: Hono, deps: RouteDeps): void {
  app.get("/api/schedules", (c) => {
    if (!deps.scheduleService) {
      return c.json({
        revision: 0,
        schedules: [],
        status: {
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
          catchUpMode: "off",
          catchUpEnabled: false,
          schedulerHealthy: false,
        },
      });
    }
    return c.json(deps.scheduleService.listResponse({ fullLedger: c.req.query("ledger") === "full" }));
  });

  // Fast ROI rollup endpoints (issue #1584). Read ONLY the materialized
  // per-schedule store — no tasks.json / hook-log scan on the request path, so
  // they stay O(1)/O(n) and never hang the way an on-request scan can.
  app.get("/api/schedules/rollups", (c) => {
    if (!deps.scheduleService) return c.json({ rollups: [] });
    return c.json({ rollups: deps.scheduleService.listRollups().map(withYield) });
  });

  app.get("/api/schedules/:id/rollup", (c) => {
    if (!deps.scheduleService) return c.json({ error: "Scheduling not configured" }, 500);
    const rollup = deps.scheduleService.getRollup(c.req.param("id"));
    if (!rollup) return c.json({ error: "Schedule not found" }, 404);
    return c.json(withYield(rollup));
  });

  app.post("/api/schedules", async (c) => {
    if (!deps.scheduleService) return c.json({ error: "Scheduling not configured" }, 500);
    try {
      const parsedBody = await parseJsonObject(c);
      if (!parsedBody) return c.json({ error: "Invalid JSON body" }, 400);
      const body = parsedBody as unknown as CreateScheduleInput;
      const schedule = await deps.scheduleService.createDefinition(body);
      return c.json(schedule, 201);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = err instanceof Error && err.name === "ScheduleValidationError" ? 400 : 500;
      const fieldErrors = fieldErrorsFrom(err);
      return c.json({ error: message, ...(fieldErrors ? { fieldErrors } : {}) }, status);
    }
  });

  app.patch("/api/schedules/:id", async (c) => {
    if (!deps.scheduleService) return c.json({ error: "Scheduling not configured" }, 500);
    const id = c.req.param("id");
    try {
      const body = await parseJsonObject(c);
      if (!body) return c.json({ error: "Invalid JSON body" }, 400);
      // enabled-only (or enabled + operatorHold) — issue #2196 hold marker for
      // critical-schedule re-arm. Keep this short-path so UI toggles stay cheap.
      if (typeof body.enabled === "boolean") {
        const keys = Object.keys(body);
        const onlyEnabled = keys.length === 1;
        const enabledPlusHold =
          keys.length === 2
          && Object.prototype.hasOwnProperty.call(body, "operatorHold")
          && typeof body.operatorHold === "boolean";
        if (onlyEnabled || enabledPlusHold) {
          return c.json(
            await deps.scheduleService.setEnabled(
              id,
              body.enabled,
              enabledPlusHold ? { operatorHold: body.operatorHold as boolean } : undefined,
            ),
          );
        }
      }

      const patch: UpdateScheduleDefinitionInput = {};
      if (typeof body.name === "string") patch.name = body.name;
      if (typeof body.cron === "string") patch.cron = body.cron;
      if (typeof body.maxTriggers === "number" || body.maxTriggers === null) patch.maxTriggers = body.maxTriggers;
      if (typeof body.cwd === "string") patch.cwd = body.cwd;
      if (body.agentType === null) patch.agentType = null;
      else if (typeof body.agentType === "string") {
        // Empty string clears the pin (follow server default).
        if (body.agentType.trim() === "") patch.agentType = null;
        else patch.agentType = normalizeAgentSelection(body.agentType);
      }
      if (body.modelTier === null) patch.modelTier = null;
      else if (isModelTier(body.modelTier)) patch.modelTier = body.modelTier;
      else if (body.modelTier !== undefined) {
        throw new ScheduleValidationError("Invalid schedule definition", {
          modelTier: "Must be one of: small",
        });
      }
      if (typeof body.effort === "string") patch.effort = body.effort;
      if (typeof body.model === "string") patch.model = body.model;
      if (typeof body.playbook === "object" && body.playbook !== null && !Array.isArray(body.playbook)) {
        const playbook = body.playbook as {
          path?: unknown;
          parameters?: unknown;
          scope?: unknown;
          sourceCwd?: unknown;
          loop?: unknown;
        };
        if (typeof playbook.path === "string") {
          patch.playbook = {
            path: playbook.path,
            parameters: typeof playbook.parameters === "object" && playbook.parameters !== null && !Array.isArray(playbook.parameters)
              ? Object.fromEntries(Object.entries(playbook.parameters).filter(([, value]) => typeof value === "string"))
              : {},
            // Carry scope through the rebuild so a PATCH doesn't strip the
            // pinned tier. Merge-carry against the existing scope happens in
            // ScheduleStore.updateDefinition.
            ...(typeof playbook.scope === "string" ? { scope: playbook.scope as PlaybookScope } : {}),
            ...(typeof playbook.sourceCwd === "string" ? { sourceCwd: playbook.sourceCwd } : {}),
            // Nested loop is accepted for create/update convenience (#1899 /
            // #2193) and normalized onto Schedule.loop in updateDefinition.
            ...(playbook.loop !== undefined
              ? { loop: parseScheduleLoopField(playbook.loop, "playbook.loop") }
              : {}),
          };
        }
      }
      // Top-level loop: set to arm loop-on-fire, null to clear, omit to leave
      // unchanged. Malformed values reject with fieldErrors (issue #2193 gap 2)
      // rather than silently dropping the field.
      if ("loop" in body) {
        patch.loop = body.loop === null
          ? null
          : parseScheduleLoopField(body.loop, "loop");
      }
      if (body.failOnPlaybookDrift === true) patch.failOnPlaybookDrift = true;
      else if (body.failOnPlaybookDrift === false || body.failOnPlaybookDrift === null) {
        patch.failOnPlaybookDrift = null;
      }
      // Declarative recovery-critical failure policy (issue #3085). `null` (or
      // 'default') clears it; a string is validated in the store. Omit leaves
      // it unchanged.
      if (body.failurePolicy === null) patch.failurePolicy = null;
      else if (typeof body.failurePolicy === "string") {
        patch.failurePolicy = body.failurePolicy as UpdateScheduleDefinitionInput["failurePolicy"];
      }

      return c.json(await deps.scheduleService.updateDefinition(id, patch));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = err instanceof Error && err.name === "ScheduleValidationError" ? 400 : 500;
      const fieldErrors = fieldErrorsFrom(err);
      return c.json({ error: message, ...(fieldErrors ? { fieldErrors } : {}) }, status);
    }
  });

  // Issue #2520: bulk-recover schedules parked by the fail-closed
  // `consecutive_failures` auto-pause in one operator action (backs
  // `kookr schedule enable --stop-reason consecutive_failures [--held-before …]`).
  // `stopReason` is required and today must be `consecutive_failures` (the only
  // bulk-recoverable auto-pause class); `heldBefore` (ISO) optionally scopes
  // recovery to holds established before a fix-commit / deploy watermark.
  app.post("/api/schedules/recover", async (c) => {
    if (!deps.scheduleService) return c.json({ error: "Scheduling not configured" }, 500);
    const body = (await parseJsonObject(c)) ?? {};
    if (body.stopReason !== "consecutive_failures") {
      return c.json(
        { error: "stopReason must be 'consecutive_failures'", code: "validation" },
        400,
      );
    }
    let heldBefore: string | undefined;
    if (body.heldBefore !== undefined) {
      if (typeof body.heldBefore !== "string" || Number.isNaN(Date.parse(body.heldBefore))) {
        return c.json(
          { error: "heldBefore must be an ISO-8601 timestamp", code: "validation" },
          400,
        );
      }
      heldBefore = body.heldBefore;
    }
    const result = await deps.scheduleService.recoverConsecutiveFailureHolds(
      heldBefore ? { heldBefore } : undefined,
    );
    return c.json({ ok: true, ...result });
  });

  // Dashboard-only atomic pause-all (Wave 3, I-02). Defaults to dryRun=true so
  // an omitted body previews without mutating live schedules.
  app.post("/api/schedules/pause-all", async (c) => {
    if (!deps.scheduleService) return c.json({ error: "Scheduling not configured" }, 500);
    if (!fromDashboard(c)) {
      return c.json(
        { error: "dashboard_only", message: "Pause All is triggered from the dashboard in a browser." },
        403,
      );
    }
    const rawText = await c.req.text();
    let parsed: unknown = {};
    if (rawText.trim() !== "") {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return c.json({ error: "Invalid JSON body", code: "validation" }, 400);
      }
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ error: "Invalid JSON body", code: "validation" }, 400);
    }
    const body = parsed as { dryRun?: unknown; idempotencyKey?: unknown };
    if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") {
      return c.json({ error: "dryRun must be a boolean", code: "validation" }, 400);
    }
    if (body.idempotencyKey !== undefined && (typeof body.idempotencyKey !== "string" || !body.idempotencyKey.trim())) {
      return c.json({ error: "idempotencyKey must be a non-empty string", code: "validation" }, 400);
    }

    const dryRun = body.dryRun ?? true;
    const nowMs = Date.now();
    const idempotencyKey = typeof body.idempotencyKey === "string"
      ? body.idempotencyKey.trim().slice(0, 200)
      : `global-pause-all:${dryRun ? "dry" : "live"}:${nowMs}`;

    if (dryRun) {
      const wouldPauseIds = deps.scheduleService
        .listResponse()
        .schedules.filter((s) => s.enabled)
        .map((s) => s.id);
      const recorded = deps.guardedEventsStore
        ? await deps.guardedEventsStore.append({
            idempotencyKey,
            source: "breaker",
            actor: "operator",
            state: "committed",
            summary: `Dry-run: Global Pause All would pause ${wouldPauseIds.length} active schedule${wouldPauseIds.length === 1 ? "" : "s"}`,
            details: { dryRun: true, activeCount: wouldPauseIds.length },
            nowMs,
          })
        : null;
      return c.json({
        ok: true,
        dryRun: true,
        wouldPauseIds,
        pausedIds: [] as string[],
        failedIds: [] as string[],
        auditRef: recorded?.event.auditRef ?? null,
        event: recorded?.event ?? null,
      });
    }

    const result = await deps.scheduleService.pauseAllEnabled();
    const recorded = deps.guardedEventsStore
      ? await deps.guardedEventsStore.append({
          idempotencyKey,
          source: "breaker",
          actor: "operator",
          state: "committed",
          summary: `Global Pause All paused ${result.pausedIds.length} active schedule${result.pausedIds.length === 1 ? "" : "s"}`,
          details: { dryRun: false, pausedCount: result.pausedIds.length, failedCount: result.failedIds.length },
          nowMs,
        })
      : null;
    return c.json({
      ok: true,
      dryRun: false,
      wouldPauseIds: result.pausedIds,
      pausedIds: result.pausedIds,
      failedIds: result.failedIds,
      auditRef: recorded?.event.auditRef ?? null,
      event: recorded?.event ?? null,
    });
  });

  app.delete("/api/schedules/:id", async (c) => {
    if (!deps.scheduleService) return c.json({ error: "Scheduling not configured" }, 500);
    const id = c.req.param("id");
    try {
      await deps.scheduleService.delete(id);
    } catch {
      return c.json({ error: "Schedule not found" }, 404);
    }
    return c.json({ ok: true });
  });

  // Archive management (issue #2981). Archiving retires an abandoned loop
  // without deleting it — the row is retained but excluded from the active
  // fleet, so it stops firing and drops off status/health/attribution. Prefer
  // this over leaving a schedule disabled-but-active (which still costs health
  // checks) when a loop has no live supply or demand.
  app.get("/api/schedules/archived", (c) => {
    if (!deps.scheduleService) return c.json({ schedules: [] });
    return c.json({ schedules: deps.scheduleService.listArchived() });
  });

  app.post("/api/schedules/:id/archive", async (c) => {
    if (!deps.scheduleService) return c.json({ error: "Scheduling not configured" }, 500);
    const id = c.req.param("id");
    let reason: string | undefined;
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (body && typeof body.reason === "string") reason = body.reason;
    try {
      return c.json(await deps.scheduleService.archive(id, reason));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = err instanceof Error && err.name === "ScheduleValidationError" ? 404 : 500;
      return c.json({ error: message }, status);
    }
  });

  app.post("/api/schedules/:id/unarchive", async (c) => {
    if (!deps.scheduleService) return c.json({ error: "Scheduling not configured" }, 500);
    const id = c.req.param("id");
    try {
      return c.json(await deps.scheduleService.unarchive(id));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = err instanceof Error && err.name === "ScheduleValidationError" ? 404 : 500;
      return c.json({ error: message }, status);
    }
  });

  app.post("/api/schedules/:id/run", async (c) => {
    if (!deps.scheduleRunner) return c.json({ error: "Scheduling not configured" }, 500);
    const id = c.req.param("id");
    const result = await deps.scheduleRunner.runNow(id);
    if (result.error) {
      const { code, status } = scheduleRunErrorResponse(result.error);
      return c.json({ error: result.error, code }, status);
    }
    return c.json({
      ok: true,
      taskId: result.taskId,
      ...(result.queued ? { queued: true } : {}),
      ...(result.parked ? { parked: true } : {}),
      ...(result.outcome ? { outcome: result.outcome } : {}),
      ...(result.reasonCode ? { reasonCode: result.reasonCode } : {}),
    });
  });

  app.post("/api/schedules/preview", async (c) => {
    if (!deps.scheduleService) return c.json({ error: "Scheduling not configured" }, 500);
    try {
      const parsedBody = await parseJsonObject(c);
      if (!parsedBody) return c.json({ error: "Invalid JSON body" }, 400);
      const body = parsedBody as { cron?: string };
      if (!body.cron || typeof body.cron !== "string") {
        return c.json({ error: "cron is required" }, 400);
      }
      return c.json(await deps.scheduleService.previewCron(body.cron));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = err instanceof Error && err.name === "ScheduleValidationError" ? 400 : 500;
      const fieldErrors = fieldErrorsFrom(err);
      return c.json({ error: message, ...(fieldErrors ? { fieldErrors } : {}) }, status);
    }
  });
}
