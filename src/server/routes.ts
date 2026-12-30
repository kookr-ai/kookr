import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { registerDiagnosticsRoutes } from './routes/diagnostics-routes.js';
import { registerKeepAliveRoutes } from './routes/keep-alive-routes.js';
import { createSnapshotMessage } from './use-cases/get-snapshot.js';
import { registerObservedActivityRoutes } from './routes/observed-activity-routes.js';
import { registerDelegationRoutes } from './delegation/routes.js';
import { registerMetricsRoutes } from './routes/metrics-routes.js';
import { registerAdminRoutes } from './routes/admin-routes.js';
import { registerMaintenanceRoutes } from './routes/maintenance-routes.js';
import { registerProjectRoutes } from './routes/project-routes.js';
import { registerDeployRoutes } from './routes/deploy-routes.js';
import { registerPluginRoutes } from './routes/plugin-routes.js';
import { registerOpenArtifactsRoutes } from './routes/open-artifacts-routes.js';
import { registerPluginDriftRoutes } from './routes/plugin-drift-routes.js';
import { registerPluginAutoUpdateRoutes } from './routes/plugin-auto-update-routes.js';
import { PluginMutationService } from './plugin-manager/mutation-service.js';
import { registerScheduleRoutes } from './routes/schedule-routes.js';
import { registerSettingsRoutes } from './routes/settings-routes.js';
import { registerClaudeAccountRoutes } from './routes/claude-account-routes.js';
import { registerOrchestrationRoutes } from './routes/orchestration-routes.js';
import { createTaskRouteLifecycleCommands, registerTaskRoutes } from './routes/task-routes.js';
import { applyDefaultAgentUpdate } from './settings-service.js';
import { registerSessionTransportRoutes } from './routes/session-transport-routes.js';
import { registerIssueClaimRoutes } from './routes/issue-claim-routes.js';
import { registerAskRoutes } from './routes/ask-routes.js';
import { registerWisdomReviewRoutes } from './routes/wisdom-review-routes.js';
import { registerInterruptedTasksRoutes } from './routes/interrupted-tasks-routes.js';
import { registerOperatorInboxRoutes } from './routes/operator-inbox-routes.js';
import { registerEnvironmentBlockerRoutes } from './routes/environment-blocker-routes.js';
import { registerSelfReportRoutes } from './routes/self-report-routes.js';
import { registerReadyQueueRoutes } from './routes/ready-queue-routes.js';
import { registerCoordinatorRoutes } from './routes/coordinator-routes.js';
import { registerAgentRoutes } from './routes/agent-routes.js';
import { registerGrokAuthRoutes } from './routes/grok-auth-routes.js';
import { registerFileRoutes } from './routes/file-routes.js';
import { registerTerminalImageRoutes } from './routes/terminal-image-routes.js';
import { registerCostComparisonRoutes } from './routes/cost-comparison-routes.js';
import { registerOutcomeLedgerRoutes } from './routes/outcome-ledger-routes.js';
import { registerTaskRelationsRoutes } from './routes/task-relations-routes.js';
import { registerTaskChangesRoutes } from './routes/task-changes-routes.js';
import { PullRequestChanges } from './task-changes-pr.js';
import { registerSupervisionRoutes } from './routes/supervision-routes.js';
import { registerSentinelRoutes } from './routes/sentinel-routes.js';
import { registerRalphRoutes } from './ralph/routes.js';
import { registerPlaybookChainRoutes } from './routes/playbook-chain-routes.js';
import { registerOssAttemptRoutes } from './routes/oss-attempts-routes.js';
import { registerShareRoutes } from './routes/share-routes.js';
import { registerContactShareRoutes } from './routes/contact-share-routes.js';
import { registerRelayConnectionRoutes } from './routes/relay-connection-routes.js';
import { registerSessionSharingRecoveryRoutes } from './routes/session-sharing-recovery-routes.js';
import { registerCollaborationPairingRoutes } from './routes/collaboration-pairing-routes.js';
import { registerViewerShareRoutes, isViewerShareRoute } from './routes/viewer-share-routes.js';
import { registerDictationCorpusRoutes } from './routes/dictation-corpus-routes.js';
import { lucyLaunchTaskSource, registerSpeechRoutes } from './routes/speech-routes.js';
import { registerLucyLiveRoutes } from './routes/lucy-live-routes.js';
import { registerLucyOperatorRoutes } from './routes/lucy-operator-routes.js';
import { registerLucyPermissionRoutes } from './routes/lucy-permission-routes.js';
import { registerLucySaysMuteRoutes } from './routes/lucy-says-mute-routes.js';
import { registerLucyStandingOrdersRoutes } from './routes/lucy-standing-orders-routes.js';
import { registerGuardedEventsRoutes } from './routes/guarded-events-routes.js';
import { registerDetectorQuarantineRoutes } from './routes/detector-quarantine-routes.js';
import { registerRuntimeBreakersRoutes } from './routes/runtime-breakers-routes.js';
import { registerGitHubPrRoutes } from './routes/github-pr-routes.js';
import { registerLucyBriefingRoutes } from './routes/lucy-briefing-routes.js';
import { mergedPrsIn, operatorBriefingInput } from './lucy-operator/briefing-source.js';
import { createLucyModelHealth } from '../core/lucy-operator/model-health.js';
import { listOperatorAsks } from '../core/operator-asks.js';
import { buildLucyOperator } from './lucy-operator/create-lucy-operator.js';
import { registerPipelineStarvationRoutes } from './routes/pipeline-starvation-routes.js';
import { PipelineStarvationService } from './pipeline-starvation-service.js';
import { launchTask } from './launch-service.js';
import { AgentSpeakCache } from './agent-speak-cache.js';
import { DEFAULT_TTS_VOICE } from './tts-manager.js';
import { TaskSpeechSummaryCache } from './task-speech-summary-cache.js';
import { CoordinatorSuppressionStore } from './coordinator/suppression-store.js';
import { createApiAuthMiddleware } from './auth.js';
import { registerAuthSessionRoutes, createCsrfMiddleware } from './auth-session.js';
import { isShareGuardedRoute } from './routes/share-routes.js';
import { readRequestBodyLimitBytesFromEnv } from './config.js';
import { createJsonRequestBodyLimitMiddleware, type RouteDeps } from './routes/shared.js';
import { TERMINAL_IMAGE_UPLOAD_PATH } from '../shared/contracts/terminal-image.js';
import { createRequestDurationMiddleware, RequestDurationMetrics } from './request-duration-metrics.js';
import { ControlPlaneLatencyMetrics } from './control-plane-latency-metrics.js';
import { createDashboardSecurityHeadersMiddleware } from './security-headers-middleware.js';
import { createInFlightRequestMiddleware, inFlightRequestRegistry } from './in-flight-request-registry.js';
import { LessonYieldHealthCache } from './lesson-yield-health-cache.js';
import { HealthBodyCacheStats } from './health-body-cache-stats.js';

export type { RouteDeps } from './routes/shared.js';

export function createRoutes(deps: RouteDeps): Hono {
  const app = new Hono();

  // Issue #708 + #846: when the server binds to a non-loopback host, enforce
  // actor auth. On loopback, keep the credential-free owner flow but reject
  // browser-origin-crossing mutations before route handlers/body parsing.
  if (deps.apiAuth) {
    app.use('*', createApiAuthMiddleware(deps.apiAuth));
    // #804: double-submit CSRF guard for owner cookie mutations. Installed right
    // after the actor gate so it only ever sees already-authenticated requests;
    // a no-op when no CSRF secret is configured (e.g. tests construct routes
    // without the session feature).
    if (deps.apiAuth.required && deps.sessionAuth) {
      app.use(
        '*',
        createCsrfMiddleware({
          apiAuth: deps.apiAuth,
          csrfSecret: deps.sessionAuth.csrfSecret,
          // The relay/contact-share routes enforce their own CSRF on the same
          // `x-kookr-csrf` header (different nonce); skip them to avoid a collision.
          // The owner viewer-share routes (#808) are under `/api/share/` too but
          // do NOT self-enforce — un-exempt them so the standard double-submit
          // guard protects them (the SPA attaches `x-kookr-csrf` transparently).
          isExempt: (path) => isShareGuardedRoute(path) && !isViewerShareRoute(path),
        }),
      );
    }
  }

  const requestDurationMetrics = deps.requestDurationMetrics ?? new RequestDurationMetrics();
  const controlPlaneLatencyMetrics = deps.controlPlaneLatencyMetrics ?? new ControlPlaneLatencyMetrics();
  app.use('*', createInFlightRequestMiddleware(inFlightRequestRegistry));
  const jsonBodyLimit = createJsonRequestBodyLimitMiddleware(
    deps.requestBodyLimitBytes ?? readRequestBodyLimitBytesFromEnv(),
  );
  // The terminal-image upload carries a raw image (screenshots routinely exceed
  // 1 MB), so it is exempt here and enforces its own larger cap in its route.
  app.use('/api/*', (c, next) => (
    c.req.path === TERMINAL_IMAGE_UPLOAD_PATH ? next() : jsonBodyLimit(c, next)
  ));
  app.use('*', createRequestDurationMiddleware(requestDurationMetrics, controlPlaneLatencyMetrics));

  // Hoist the coordinator-suppression-store fallback so task-routes (PATCH /edges
  // snapshot broadcast) and coordinator-routes (3 mutation handlers) share one
  // instance. Pre-split, a single closure-scoped store backed both call sites;
  // splitting the module would otherwise leave each module to construct its own
  // fallback, silently diverging the suppression view across the two surfaces.
  const sharedDeps: RouteDeps = {
    ...deps,
    // REST-driven terminal transitions must release issue claims (RFC R8);
    // task-routes builds its LifecycleDeps field-by-field, so the registry
    // must be threaded explicitly (dogfood regression, see TaskRouteDeps).
    ...(deps.issueClaims ? { issueClaimRegistry: deps.issueClaims.registry } : {}),
    requestDurationMetrics,
    controlPlaneLatencyMetrics,
    lucyModelHealth: deps.lucyModelHealth ?? createLucyModelHealth(),
    // One PR file-list cache (60 s TTL) shared by the Changes tab and Lucy's read_task_changes (#4696).
    pullRequestChanges: deps.pullRequestChanges ?? new PullRequestChanges(),
    coordinatorSuppressions:
      deps.coordinatorSuppressions ?? new CoordinatorSuppressionStore(deps.kookrDir ?? deps.serverCwd),
    // Shared lesson-yield cache so /api/health and /metrics see the same
    // days=1 snapshot (issue #1857). Metrics only reads; diagnostics scans.
    lessonYieldHealth: deps.lessonYieldHealth ?? new LessonYieldHealthCache(),
    // Shared health-body cache timing gauges so /api/health and /metrics report
    // the same assemblyMs / cacheAgeMs (issue #2497). Diagnostics records on
    // each assembly; metrics only reads.
    healthBodyCacheStats: deps.healthBodyCacheStats ?? new HealthBodyCacheStats(),
    // One module-owned lock + backup shared by the plugin routes and the
    // Layer-4 auto-update runner so no two mutation paths touch ~/.claude/plugins
    // concurrently (RFC Layer 0 / R8).
    pluginMutationService: deps.pluginMutationService ?? new PluginMutationService(),
  };

  // #804: browser cookie-exchange endpoint (POST /api/auth/session). Allow-listed
  // past the actor gate (isUnauthenticatedRoute) but enforces its own same-origin
  // + transport-posture checks. A no-op 503 when the session feature is unconfigured.
  registerAuthSessionRoutes(app, {
    apiAuth: sharedDeps.apiAuth,
    sessionAuth: sharedDeps.sessionAuth,
    // #808: a viewer cookie exchange is a `session-established` audit event (R10).
    auditLog: sharedDeps.viewerShare?.auditLog,
  });

  registerDiagnosticsRoutes(app, sharedDeps);
  // Hermes observed-activity bridge (jeanibarz/hermes-fleet#15). Self-gates on
  // `hermesFleetOptIn` + a configured observer token; registers nothing otherwise.
  registerObservedActivityRoutes(app, sharedDeps);
  // Kookr->Hermes delegation (RFC rfc-kookr-hermes-delegation, slice 1a). Always
  // registered; answers 503 delegation_disabled unless bootstrap built a service.
  registerDelegationRoutes(app, sharedDeps);
  registerMetricsRoutes(app, sharedDeps);
  registerAdminRoutes(app, sharedDeps);
  registerMaintenanceRoutes(app, sharedDeps);
  registerSettingsRoutes(app, sharedDeps);
  registerClaudeAccountRoutes(app, sharedDeps);
  registerOrchestrationRoutes(app, sharedDeps);
  registerRalphRoutes(app, sharedDeps);
  registerPlaybookChainRoutes(app, sharedDeps);
  // Inject the typed default-agent update op so task migration's "set as
  // default" toggle declares its settings dependency (issue #1463) instead of
  // casting TaskRouteDeps to the full RouteDeps at the call site. `sharedDeps`
  // (a RouteDeps) satisfies the narrow SettingsMutationDeps contract.
  const taskRouteDeps = {
    ...sharedDeps,
    applyDefaultAgentUpdate: (agent: Parameters<typeof applyDefaultAgentUpdate>[1], actorHeader: Parameters<typeof applyDefaultAgentUpdate>[2]) =>
      applyDefaultAgentUpdate(sharedDeps, agent, actorHeader),
  };
  // One instance of the lifecycle commands for every HTTP caller that completes a task: the task
  // routes, and Lucy's close action once the operator has confirmed its card.
  const taskLifecycleCommands = createTaskRouteLifecycleCommands(taskRouteDeps);
  registerTaskRoutes(app, { ...taskRouteDeps, lifecycleCommands: taskLifecycleCommands });
  // Issue #4241: a parent task or the operator extends a warned task's deadline.
  registerKeepAliveRoutes(app, {
    ...sharedDeps,
    broadcastSnapshot: () => sharedDeps.broadcastToAll(createSnapshotMessage({
      monitor: sharedDeps.monitor,
      serverCwd: sharedDeps.serverCwd,
      activityMetaProvider: sharedDeps.hookIngestion,
      relationTaskStore: sharedDeps.taskStore,
      getLongRunningJobReclaimCapMs: sharedDeps.getLongRunningJobReclaimCapMs,
    })),
  });
  if (sharedDeps.interruptedTasks) {
    sharedDeps.interruptedTasks.bindReopen((taskId) =>
      // A restart interrupted this task; resuming it asks no new work of it.
      taskLifecycleCommands.reopenTask(taskId, {
        recordNewWork: false,
        actor: { source: 'api', actorId: 'kookr:interrupted-tasks' },
      }));
    registerInterruptedTasksRoutes(app, { service: sharedDeps.interruptedTasks.service, taskStore: sharedDeps.taskStore });
  }
  // Ready queue (issue #3933). Registered after task routes, which wire the
  // queue's launch path to the POST /api/tasks handler.
  registerReadyQueueRoutes(app, sharedDeps);
  registerSessionTransportRoutes(app, sharedDeps);
  registerCoordinatorRoutes(app, sharedDeps);
  registerAgentRoutes(app, sharedDeps);
  registerGrokAuthRoutes(app, {
    homedir: sharedDeps.hookHomeDir,
    settings: sharedDeps.settings,
    // #2537: same cache the launch path reads, so the preflight verdict and a
    // concurrent launch cannot disagree within the cache TTL.
    ...(sharedDeps.grokAuthAvailability
      ? { grokAuthAvailability: sharedDeps.grokAuthAvailability }
      : {}),
  });
  registerFileRoutes(app, sharedDeps);
  registerTerminalImageRoutes(app, sharedDeps);
  registerTaskRelationsRoutes(app, sharedDeps);
  registerTaskChangesRoutes(app, sharedDeps, undefined, sharedDeps.pullRequestChanges);
  registerSupervisionRoutes(app, sharedDeps);
  registerSentinelRoutes(app, sharedDeps);
  if (sharedDeps.issueClaims) registerIssueClaimRoutes(app, sharedDeps.issueClaims);
  registerAskRoutes(app, sharedDeps.asks ?? {});
  registerWisdomReviewRoutes(app, sharedDeps.wisdomReview ? { service: sharedDeps.wisdomReview } : {});
  registerOperatorInboxRoutes(app, {
    taskStore: sharedDeps.taskStore,
    monitor: sharedDeps.monitor,
    ...(sharedDeps.asks?.service ? { asks: sharedDeps.asks.service } : {}),
    ...(sharedDeps.integrationTrainMonitor ? { train: sharedDeps.integrationTrainMonitor } : {}),
  });
  if (sharedDeps.environmentBlockerRegistry) {
    registerEnvironmentBlockerRoutes(app, { registry: sharedDeps.environmentBlockerRegistry });
  }
  // Route the report onto the operational-alert channel the server already
  // owns, rather than minting a second sink on the same file (see the
  // single-instance rule in `index.ts`). Without that wiring — lightweight
  // route-only test harnesses — a report still reaches a connected dashboard,
  // and the route says so at registration.
  registerSelfReportRoutes(app, sharedDeps.emitOperationalAlert
    ? { emitOperationalAlert: sharedDeps.emitOperationalAlert }
    : { emitOperationalAlert: sharedDeps.broadcastToAll, broadcastOnly: true });
  registerCostComparisonRoutes(app, sharedDeps);
  registerOutcomeLedgerRoutes(app, sharedDeps);
  // Issue #1715: batch blocked-empty → on-demand idea-scout + starvation alert.
  // Built from the same launchServiceDeps the task/schedule paths use so spawn
  // goes through capacity admission, idempotency, and audit provenance.
  // Optional pre-built service lets bootstrap wire terminal reconcile (PR2).
  const pipelineStarvation = sharedDeps.pipelineStarvation ?? new PipelineStarvationService({
    taskStore: sharedDeps.taskStore,
    launcher: (opts) => launchTask(sharedDeps.launchServiceDeps, opts),
    broadcast: sharedDeps.broadcastToAll,
    kookrDir: sharedDeps.kookrDir,
    log: (line) => console.log(line),
  });
  registerPipelineStarvationRoutes(app, { pipelineStarvation });
  registerProjectRoutes(app, sharedDeps);
  registerOssAttemptRoutes(app, sharedDeps);
  registerScheduleRoutes(app, sharedDeps);
  registerDeployRoutes(app, sharedDeps);
  registerPluginRoutes(app, sharedDeps);
  registerOpenArtifactsRoutes(app);
  registerPluginDriftRoutes(app, sharedDeps);
  registerPluginAutoUpdateRoutes(app, sharedDeps);
  registerContactShareRoutes(app, sharedDeps);
  registerShareRoutes(app, sharedDeps);
  registerRelayConnectionRoutes(app, sharedDeps);
  registerSessionSharingRecoveryRoutes(app, sharedDeps);
  registerCollaborationPairingRoutes(app, sharedDeps);
  registerViewerShareRoutes(app, sharedDeps);

  const speakEnabled = deps.speakFindingEnabled !== false;
  const ttsBreaker = deps.circuitBreakerRegistry?.get('tts');
  const speakCache = deps.ttsUrl
    ? new AgentSpeakCache({
        llmClient: deps.llmClient ?? null,
        ttsUrl: deps.ttsUrl,
        voice: deps.ttsVoice ?? DEFAULT_TTS_VOICE,
        ttsBreaker,
      })
    : null;
  const taskSpeakCache = deps.ttsUrl
    ? new TaskSpeechSummaryCache({
        llmClient: deps.llmClient ?? null,
        ttsUrl: deps.ttsUrl,
        voice: deps.ttsVoice ?? DEFAULT_TTS_VOICE,
        ttsBreaker,
      })
    : null;
  registerDictationCorpusRoutes(app, sharedDeps);
  registerSpeechRoutes(app, sharedDeps, {
    enabled: speakEnabled,
    cache: speakCache,
    taskCache: taskSpeakCache,
    ttsUrl: deps.ttsUrl,
    ttsVoice: deps.ttsVoice ?? DEFAULT_TTS_VOICE,
    lucyLog: deps.lucyInteractionLog,
    lucyLogPath: deps.lucyInteractionLogPath,
    launchTaskSource: lucyLaunchTaskSource(sharedDeps.taskStore, sharedDeps.kookrDir),
  });
  registerLucyLiveRoutes(app, { lucyLiveStatus: deps.lucyLiveStatus, getLucyLiveStatus: deps.getLucyLiveStatus });
  const lucyOperator = buildLucyOperator(sharedDeps, { lifecycleCommands: taskLifecycleCommands }, sharedDeps.pullRequestChanges);
  registerLucyOperatorRoutes(app, { lucyOperator, speech: sharedDeps.asks?.speech });
  registerLucyStandingOrdersRoutes(app, { store: sharedDeps.lucyStandingOrders });
  registerGuardedEventsRoutes(app, { store: sharedDeps.guardedEventsStore });
  registerDetectorQuarantineRoutes(app, { store: sharedDeps.detectorQuarantineStore });
  registerRuntimeBreakersRoutes(app, { store: sharedDeps.runtimeBreakersStore });
  registerGitHubPrRoutes(app, {
    guardedEventsStore: sharedDeps.guardedEventsStore,
    execGh: sharedDeps.execGh,
  });
  registerLucyBriefingRoutes(app, {
    lucyOperator,
    // The same task list, findings and questions her board reads, so the briefing and her answers agree.
    getInput: (away) => operatorBriefingInput(
      sharedDeps.taskStore.viewTasks(),
      sharedDeps.queue.inspectActive(),
      sharedDeps.asks?.service
        ? listOperatorAsks(sharedDeps.asks.service.all(), Date.now(), (taskId) => sharedDeps.taskStore.getTask(taskId)?.name, (taskId) => sharedDeps.taskStore.getTask(taskId)?.status)
        : [],
      // Back after a while: also how many pull requests merged in that time.
      away ? { ...away, mergedPrs: mergedPrsIn(sharedDeps.githubStateStore.getAllPRStates(), away.sinceMs, Date.now()) } : undefined,
    ),
  });
  registerLucySaysMuteRoutes(app, { settings: sharedDeps.settings });
  registerLucyPermissionRoutes(app, {
    ...(sharedDeps.lucyPermissionNotices ? { notices: sharedDeps.lucyPermissionNotices } : {}),
    ...(sharedDeps.asks?.speech ? { speech: sharedDeps.asks.speech } : {}),
  });

  // Dashboard response headers:
  // - security headers apply to HTML and static assets
  // - /assets/* have content hashes in filenames → cache forever ONLY when a real
  //   non-HTML 2xx asset was served; never stamp `immutable` onto a 404 or an
  //   HTML fallback (otherwise browsers permanently cache the broken body and
  //   even a full reload keeps failing dynamic imports)
  // - everything else (index.html) → always revalidate so deploys take effect
  app.use('/*', createDashboardSecurityHeadersMiddleware());
  app.use('/*', async (c, next) => {
    await next();
    if (c.req.path.startsWith('/assets/')) {
      const contentType = (c.res.headers.get('content-type') ?? '').toLowerCase();
      const isValidAsset = c.res.status >= 200 && c.res.status < 300 && !contentType.includes('text/html');
      c.header('Cache-Control', isValidAsset ? 'public, max-age=31536000, immutable' : 'no-store');
    } else if (
      !c.req.path.startsWith('/api/')
      && !c.req.path.startsWith('/ws')
      && !c.req.path.startsWith('/_kookr/')
    ) {
      c.header('Cache-Control', 'no-cache');
    }
  });

  // Safe, side-effect-free HTTP-cache eviction endpoint used by the dashboard's
  // chunk-load recovery path (and once on boot to heal browsers that cached
  // `immutable` 404s from older builds before #4464). Placed outside `/api/` so
  // loopback, remote owners, and read-only viewers can all clear a poisoned
  // browser cache without auth friction; rejects explicit cross-site fetches
  // and clears only the HTTP cache (`Clear-Site-Data: "cache"` leaves cookies
  // and localStorage/sessionStorage untouched).
  app.get('/_kookr/clear-cache', (c) => {
    c.header('Cache-Control', 'no-store');
    if (c.req.header('sec-fetch-site')?.toLowerCase() === 'cross-site') {
      return c.text('Forbidden', 403);
    }
    c.header('Clear-Site-Data', '"cache"');
    return c.body(null, 204);
  });

  // Serve frontend static files from dist/frontend. In dev mode the frontend
  // is served by Vite on its own port, so dist/frontend doesn't exist — skip
  // registering serveStatic to avoid its "root path is not found" warning on
  // every request. The notFound handler below still returns a useful message
  // when a user hits the backend for frontend assets without a build.
  if (existsSync(deps.frontendDir)) {
    app.use('/*', serveStatic({ root: deps.frontendDir }));
  }

  // SPA fallback — uses notFound handler so routes registered later (e.g. test
  // endpoints) are checked before this fallback fires.
  app.notFound(async (c) => {
    // API routes should return 404 JSON, not the SPA HTML
    if (c.req.path.startsWith('/api/')) {
      return c.json({ error: 'Not Found' }, 404);
    }
    // Missing hashed assets must return 404 (never index.html). Returning 200
    // HTML for a missing JS/CSS chunk confuses module loaders and, if paired
    // with aggressive caching, poisons the browser cache across reloads.
    if (c.req.path.startsWith('/assets/')) {
      c.header('Cache-Control', 'no-store');
      return c.text('Asset not found', 404);
    }
    try {
      const indexPath = join(deps.frontendDir, 'index.html');
      const html = await readFile(indexPath, 'utf-8');
      c.header('Cache-Control', 'no-cache');
      return c.html(html);
    } catch {
      return c.text('Frontend not built. Run: pnpm build:frontend', 404);
    }
  });

  return app;
}
