/**
 * Builds Lucy's operator conversation from the server's own parts: the configuration
 * resolved at start-up, the model stream (Baseten or OpenRouter), and a look source over the task list,
 * the findings, the quota and the projects.
 *
 * Returns what the route needs: nothing when the setting is off (the route answers
 * 404), a reason when it is on but unusable (503), or the service.
 */

import { createBasetenChatStream } from '../../adapters/llm/baseten-chat-stream.js';
import { createOpenRouterChatStream } from '../../adapters/llm/openrouter-chat-stream.js';
import { summarizeLucySpend } from '../../core/lucy-operator/spend.js';
import type { TokenUsage } from '../../core/usage-types.js';
import { listOperatorAsks } from '../../core/operator-asks.js';
import { listProjectSummaries } from '../routes/project-routes.js';
import type { LucyOperatorRouteDeps } from '../routes/lucy-operator-routes.js';
import type { RouteDeps } from '../routes/shared.js';
import { evaluatePRMergeReadiness } from '../../adapters/github-fetcher.js';
import type { GitHubPRState } from '../../core/github-types.js';
import type { LucyTaskPullRequest } from '../../core/lucy-operator/board.js';
import type { LucyLookSource, LucyTaskChangesResult, LucyTaskPullRequestDetail } from '../../core/lucy-operator/tools.js';
import { splitOwnPullRequests } from '../../shared/task-own-pull-requests.js';
import { defaultGitRunner, listTaskChanges, readTaskChangeFile, type GitRunner } from '../task-changes.js';
import { PullRequestChanges, type PullRequestRef } from '../task-changes-pr.js';
import { renderTerminalScreenTextIsolated } from '../terminal-snapshot-worker.js';
import { getLucyBudgetSnapshot } from '../../core/lucy-operator/diagnostics.js';
import { createLucyModelHealth } from '../../core/lucy-operator/model-health.js';
import { isWithinAllowedProject } from '../../integrations/telegram/tasks-command.js';
import { createLucyLookSource, type LookTask } from './look-source.js';
import { operatorBriefingInput } from './briefing-source.js';
import { createStandingOrderProposals } from './standing-order-proposals.js';
import { createLucyOperator } from './service.js';
import { buildLucyLaunchController, selectLaunchableProjects } from './launch-wiring.js';
import { buildLucyActionController, type LucyActionWiring } from './action-wiring.js';
import type { LucyActionController } from './action-controller.js';
import type { LucyLaunchController } from './launch-controller.js';

const LUCY_SPEND_CACHE_TTL_MS = 60_000;
const SAFE_BASE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

function toLucyPullRequest(pr: GitHubPRState): LucyTaskPullRequest {
  const checks = Array.isArray(pr.checks) ? pr.checks : [];
  const readiness = evaluatePRMergeReadiness({ ...pr, checks });
  const failingCheckCount = readiness.failingChecks.length;
  const pendingCheckCount = readiness.pendingChecks.length;
  const unresolvedThreadCount = Array.isArray(pr.unresolvedThreads)
    ? pr.unresolvedThreads.filter((thread) => !thread.isResolved).length
    : 0;
  return {
    number: pr.ref.number,
    status: pr.status,
    ...(pr.mergeable ? { mergeable: pr.mergeable } : {}),
    ...(pr.reviewDecision !== undefined ? { reviewDecision: pr.reviewDecision } : {}),
    ...(failingCheckCount > 0 ? { failingCheckCount } : {}),
    ...(pendingCheckCount > 0 ? { pendingCheckCount } : {}),
    ...(unresolvedThreadCount > 0 ? { unresolvedThreadCount } : {}),
    ...(pr.delivery?.stage ? { deliveryStage: pr.delivery.stage } : {}),
  };
}

function toLucyPullRequestDetail(pr: GitHubPRState): LucyTaskPullRequestDetail {
  const checks = Array.isArray(pr.checks) ? pr.checks : [];
  const readiness = evaluatePRMergeReadiness({ ...pr, checks });
  const unresolvedThreads = Array.isArray(pr.unresolvedThreads)
    ? pr.unresolvedThreads
      .filter((thread) => !thread.isResolved)
      .map((thread) => ({
        author: thread.author,
        body: thread.body,
        ...(thread.path !== undefined ? { path: thread.path } : {}),
        ...(thread.line !== undefined ? { line: thread.line } : {}),
      }))
    : [];
  return {
    number: pr.ref.number,
    status: pr.status,
    title: pr.title ?? '',
    mergeable: pr.mergeable ?? 'UNKNOWN',
    reviewDecision: pr.reviewDecision ?? null,
    failingChecks: readiness.failingChecks,
    pendingChecks: readiness.pendingChecks,
    unresolvedThreads,
    ...(pr.delivery
      ? {
        delivery: {
          stage: pr.delivery.stage,
          integrationBranch: pr.delivery.integrationBranch,
          ...(pr.delivery.revert
            ? {
              ...(pr.delivery.revert.attempt !== undefined ? { attempt: pr.delivery.revert.attempt } : {}),
              ...(pr.delivery.revert.maxAttempts !== undefined ? { maxAttempts: pr.delivery.revert.maxAttempts } : {}),
              needsHuman: pr.delivery.revert.needsHuman,
              failingTests: pr.delivery.revert.failingTests,
            }
            : {}),
        },
      }
      : {}),
  };
}

async function readWorktreeStatus(
  repoRoot: string,
  baseRef: string,
  runGit: GitRunner,
): Promise<{ commitsAhead?: number; hasUncommitted?: boolean; lastCommitSubject?: string }> {
  const [countRes, statusRes] = await Promise.all([
    SAFE_BASE_REF.test(baseRef) && !baseRef.includes('..')
      ? runGit(['rev-list', '--count', `${baseRef}..HEAD`], repoRoot)
      : Promise.resolve(null),
    runGit(['status', '--porcelain', '-z'], repoRoot),
  ]);
  const parsedCount = countRes?.ok ? Number.parseInt(countRes.stdout.trim(), 10) : Number.NaN;
  const commitsAhead = Number.isFinite(parsedCount) && parsedCount >= 0 ? parsedCount : undefined;
  const hasUncommitted = statusRes.ok ? statusRes.stdout.length > 0 : undefined;
  let lastCommitSubject: string | undefined;
  if (commitsAhead !== undefined && commitsAhead > 0) {
    const logRes = await runGit(['log', '-1', '--pretty=%s'], repoRoot);
    const subject = logRes.ok ? logRes.stdout.trim() : '';
    if (subject) lastCommitSubject = subject;
  }
  return {
    ...(commitsAhead !== undefined ? { commitsAhead } : {}),
    ...(hasUncommitted !== undefined ? { hasUncommitted } : {}),
    ...(lastCommitSubject !== undefined ? { lastCommitSubject } : {}),
  };
}

/**
 * Reads a task's change summary or single-file patch for `read_task_changes` (#4366),
 * reusing the Changes tab helpers (`listTaskChanges`, `readTaskChangeFile` allow-list,
 * and `PullRequestChanges` fallback when the worktree is gone).
 */
export function createLucyTaskChangesReader(
  deps: Pick<RouteDeps, 'githubStateStore'>,
  runGit: GitRunner = defaultGitRunner,
  pullRequests: PullRequestChanges = new PullRequestChanges(),
): (task: LookTask, filePath?: string) => Promise<LucyTaskChangesResult | null> {
  function ownPullRequest(task: LookTask): PullRequestRef | null {
    const tracked = deps.githubStateStore.getTaskState(task.id).prs;
    const branch = task.sessions[task.sessions.length - 1]?.gitBranch;
    const createdAt = typeof task.createdAt === 'number'
      ? (Number.isFinite(task.createdAt) ? new Date(task.createdAt) : null)
      : task.createdAt;
    const own = splitOwnPullRequests(tracked, { branch, createdAt }).own
      .filter((pr) => pr.status !== 'closed');
    const openedMs = (pr: (typeof own)[number]) => (pr.createdAt === undefined ? 0 : new Date(pr.createdAt).getTime() || 0);
    const newest = own.reduce<(typeof own)[number] | null>((best, pr) => (!best || openedMs(pr) > openedMs(best) ? pr : best), null);
    if (!newest) return null;
    return {
      owner: newest.ref.owner,
      repo: newest.ref.repo,
      number: newest.ref.number,
      url: newest.ref.url,
      branch: newest.branch,
      baseBranch: newest.baseBranch,
    };
  }

  return async (task, filePath) => {
    const cwd = task.sessions[task.sessions.length - 1]?.cwd ?? task.cwd;
    const prs = deps.githubStateStore.getTaskState(task.id).prs
      .filter((pr) => pr.status !== 'closed')
      .map((pr) => ({ branch: pr.branch, baseBranch: pr.baseBranch }));

    if (filePath !== undefined) {
      const res = await readTaskChangeFile(cwd, prs, filePath, runGit);
      if (res === null) return { kind: 'not_in_change_list', path: filePath };
      if (res.kind === 'unavailable' && (res.reason === 'worktree_gone' || res.reason === 'no_cwd')) {
        const pr = ownPullRequest(task);
        if (!pr) return res;
        const fromPr = await pullRequests.file(pr, filePath);
        if (fromPr === null) return { kind: 'not_in_change_list', path: filePath };
        if (fromPr === undefined) return { kind: 'unavailable', reason: 'pull_request_unreachable' };
        return fromPr.kind === 'unavailable' ? fromPr : { ...fromPr, source: 'pull_request' };
      }
      return res.kind === 'unavailable' ? res : { ...res, source: 'worktree' };
    }

    const res = await listTaskChanges(cwd, prs, runGit);
    if (res.kind === 'unavailable' && (res.reason === 'worktree_gone' || res.reason === 'no_cwd')) {
      const pr = ownPullRequest(task);
      if (!pr) return res;
      const fromPr = await pullRequests.list(pr);
      if (!fromPr || fromPr.kind !== 'ok') return { kind: 'unavailable', reason: 'pull_request_unreachable' };
      return {
        kind: 'summary',
        source: 'pull_request',
        baseRef: fromPr.baseRef,
        branch: fromPr.branch,
        ...(fromPr.pullRequest ? { pullRequestNumber: fromPr.pullRequest.number } : {}),
        truncated: fromPr.truncated,
        files: fromPr.files,
      };
    }
    if (res.kind !== 'ok') return res;
    const status = res.repoRoot ? await readWorktreeStatus(res.repoRoot, res.baseRef, runGit) : {};
    return {
      kind: 'summary',
      source: 'worktree',
      baseRef: res.baseRef,
      branch: res.branch,
      ...status,
      truncated: res.truncated,
      files: res.files,
    };
  };
}

/** Connect her look-ups to the server's stores. Exported so the connections can be tested one by one. */
export function buildLucyLookSource(
  deps: RouteDeps,
  options: { launching?: boolean; allowedCwds?: readonly string[]; pullRequests?: PullRequestChanges } = {},
): LucyLookSource {
  // A scoped source (a remote chat, issue #4393) shows only the tasks inside the allowed folders, and only
  // the findings, questions and permission cards of those tasks: what `/tasks` and `/brief` already do.
  const scope = options.allowedCwds ? [...options.allowedCwds] : undefined;
  const getTasks = () => (scope ? deps.taskStore.viewTasks().filter((task) => isWithinAllowedProject(task.cwd, scope)) : deps.taskStore.viewTasks());
  const inScope = (taskId: string): boolean => !scope || getTasks().some((task) => task.id === taskId);
  const spendCache = new Map<string, { atMs: number; value: ReturnType<typeof summarizeLucySpend> }>();
  const getTaskChanges = createLucyTaskChangesReader(deps, defaultGitRunner, options.pullRequests);
  return createLucyLookSource({
    getTasks,
    // `inspectActive` only reads; `getAll` would also bring expired snoozes back as a side effect.
    getFindings: () => {
      const findings = deps.queue.inspectActive();
      if (!scope) return findings;
      const sessions = new Set(getTasks().flatMap((task) => task.sessions.map((session) => session.tmuxSession)));
      return findings.filter((finding) => sessions.has(finding.agentId));
    },
    // The all-time total covers every project, so a scoped source leaves it out rather than show it.
    ...(scope ? {} : { getLifetimeSpendUsd: () => deps.taskStore.getLifetimeSpendUsd() }),
    // The dashboard's own 24h/7d figure (the outcome ledger window) over the live task list, so it needs no disk read.
    // A scoped source sums only the tasks it can see: another project's cost or name never reaches a remote chat.
    getSpend: (window) => {
      const nowMs = Date.now();
      const cached = spendCache.get(window);
      if (cached && nowMs - cached.atMs < LUCY_SPEND_CACHE_TTL_MS) {
        return cached.value;
      }
      const tasks = [...getTasks()];
      const liveUsage = new Map<string, TokenUsage>();
      for (const task of tasks) {
        const usage = deps.tokenTracker?.getUsage(task.id);
        if (usage) liveUsage.set(task.id, usage);
      }
      const value = summarizeLucySpend(tasks, window, nowMs, liveUsage);
      spendCache.set(window, { atMs: nowMs, value });
      return value;
    },
    // The same list the panel and the spoken briefing use, so she and the card agree on what is waiting.
    getAsks: () => (deps.asks?.service
      ? listOperatorAsks(deps.asks.service.all(), Date.now(), (taskId) => deps.taskStore.getTask(taskId)?.name, (taskId) => deps.taskStore.getTask(taskId)?.status).filter((ask) => !scope || inScope(ask.taskId))
      : []),
    // The cards on her panel, so the board says what a blocked task wants to run and whether its buttons still work.
    getPermissionCards: () => (deps.lucyPermissionNotices?.list() ?? []).filter((card) => !scope || inScope(card.taskId)),
    getQuota: () => deps.getQuotaStatus?.() ?? null,
    getReferences: (taskId) => deps.githubStateStore.getReferences(taskId),
    // Delivery facts: the pull requests seen in the task's own work and whether each merged. One that is
    // only cited in the task's request (`detectedFrom === 'prompt'`) is not the task's delivery and is left out.
    getPullRequests: (taskId) => deps.githubStateStore.getTaskState(taskId).prs
      .filter((pr) => pr.ref.detectedFrom !== 'prompt')
      .map(toLucyPullRequest),
    getPullRequestDetails: (taskId) => deps.githubStateStore.getTaskState(taskId).prs
      .filter((pr) => pr.ref.detectedFrom !== 'prompt')
      .map(toLucyPullRequestDetail),
    readTerminalStream: async (task) => {
      const session = [...task.sessions].reverse().find((s) => s.lastStatus !== 'completed' && s.lastStatus !== 'aborted');
      if (session && typeof deps.adapter.captureDisplay === 'function') {
        try {
          const text = await deps.adapter.captureDisplay(session.tmuxSession);
          if (text.length > 0) return { text, live: true };
        } catch {
          // The session may be going away; the saved tail below is the fallback, as for GET /api/tasks/:id/tail.
        }
      }
      const stored = await deps.taskTailStore?.getByTaskId(task.id);
      return stored ? { text: stored.text, live: false } : null;
    },
    renderScreenText: renderTerminalScreenTextIsolated,
    getTaskChanges,
    // A scoped source lists the projects of the tasks it can see (the look source's own fallback).
    listProjects: !scope && deps.ledgerAnalytics && deps.projectConfigStore
      ? async () => {
        const summaries = await listProjectSummaries(deps);
        // Only when launching is on is the marking meaningful; otherwise she is not told where she may launch.
        if (!options.launching) return summaries;
        const launchable = new Set(selectLaunchableProjects(summaries).map((entry) => entry.summary));
        return summaries.map((summary) => ({ displayName: summary.displayName, activeAgents: summary.activeAgents, findingCount: summary.findingCount, launchable: launchable.has(summary), ...(summary.costUsd !== undefined ? { costUsd: summary.costUsd, ...(summary.costPartial ? { costPartial: true } : {}) } : {}) }));
      }
      : undefined,
  });
}

export function buildLucyOperator(
  deps: RouteDeps,
  wiring: LucyActionWiring = {},
  pullRequests: PullRequestChanges = deps.pullRequestChanges ?? new PullRequestChanges(),
): LucyOperatorRouteDeps['lucyOperator'] {
  const config = deps.lucyOperatorConfig;
  if (!config || !config.enabled) return undefined;
  if (!config.ok) return { unavailableReason: config.reason };

  // One breaker and one health record for every call to her model: the conversation and the writers of a
  // launch, a reply and an answer reach the same provider, so a dead one is noticed once for all of them.
  const modelHealth = deps.lucyModelHealth ?? createLucyModelHealth();
  const model = modelHealth.guard(config.provider === 'baseten' ? createBasetenChatStream(config.model) : createOpenRouterChatStream(config.model));
  // Launching is a second switch: she can answer questions without ever being able to propose a task.
  // The same switch lets her act on existing tasks (answer a question, reply, close). One card is on
  // screen for all of her proposals, so each holder clears the other's card when it makes a new one.
  let launch: LucyLaunchController | undefined;
  let actions: LucyActionController | undefined;
  if (config.launch) {
    launch = buildLucyLaunchController(deps, model, deps.lucyInteractionLog, { onHeld: () => actions?.dropPending(), modelName: config.model.model });
    actions = buildLucyActionController(deps, model, deps.lucyInteractionLog, { ...wiring, onHeld: () => launch?.dropPending(), modelName: config.model.model });
  }
  const service = createLucyOperator({
    model,
    modelName: config.model.model,
    source: buildLucyLookSource(deps, { launching: Boolean(config.launch), pullRequests }),
    scopeSource: (allowedCwds) => buildLucyLookSource(deps, { allowedCwds, pullRequests }),
    budget: () => getLucyBudgetSnapshot(),
    // The facts of the opening briefing (the same ones its route reads): her answer when the model is not.
    briefing: () => operatorBriefingInput(
      deps.taskStore.viewTasks(),
      deps.queue.inspectActive(),
      deps.asks?.service ? listOperatorAsks(deps.asks.service.all(), Date.now(), (taskId) => deps.taskStore.getTask(taskId)?.name, (taskId) => deps.taskStore.getTask(taskId)?.status) : [],
    ),
    onModelFailure: (err) => modelHealth.recordFailure(err),
    ...(launch ? { launch } : {}),
    ...(actions ? { actions } : {}),
    log: deps.lucyInteractionLog,
    ...(deps.lucyStandingOrders ? { standingOrderProposals: createStandingOrderProposals({ store: deps.lucyStandingOrders }) } : {}),
    ...(deps.lucyStandingOrders ? { standingOrders: () => deps.lucyStandingOrders!.list().map((order) => order.text) } : {}),
    ...(deps.lucyStateStore ? { store: deps.lucyStateStore } : {}),
    // One record for the whole server of what she said without being asked; every turn is shown it.
    ...(deps.lucyUnprompted ? { unprompted: (conversationId: string) => deps.lucyUnprompted!.recent(conversationId) } : {}),
  });
  // Lucy live (Talk) is built before the routes; it finds the service here when a turn starts.
  deps.lucyOperatorHolder?.set(service);
  return { service };
}
