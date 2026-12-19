import type { TaskStore } from './tasks.js';
import type { AgentEvent } from './types.js';
import type {
  GitHubFetcher,
  GitHubIssueState,
  GitHubPRState,
  GitHubRateLimit,
  GitHubReference,
  GitHubRepoHealthFetchResult,
  GitHubScannerConfig,
  GitHubStateChange,
} from './github-types.js';
import { GitHubStateStore } from './github-state-store.js';
import {
  extractAuthorshipFromEvents,
  extractRefsFromEvents,
  extractRefsFromPrompt,
  toGitHubReferences,
} from './github-reference-scanner.js';
import { diffPRState, diffIssueState } from './github-state-differ.js';
import { isSafeGithubProjectId, projectIdToOwnerRepo } from './project-identity.js';
import type { ProjectRepoHealth } from './project-summary.js';
import { isTerminalStatus } from './task-status.js';

/** How often the per-repo health batch (issues/PRs counts + pending list) is refetched. */
export const REPO_HEALTH_INTERVAL_MS = 600_000;
/** Watchdog: force-clear repoHealthInflight if a tick has not finished within this window. */
const REPO_HEALTH_WATCHDOG_MS = 60_000;

export type RepoHealthFetcher = (
  repos: ReadonlyArray<{ projectId: string; owner: string; repo: string }>,
  login: string | null,
) => Promise<RepoHealthFetchResult>;

export type RepoHealthFetchResult = GitHubRepoHealthFetchResult<ProjectRepoHealth>;

/** Resolves the authenticated `gh` login (e.g. "jeanibarz") or null if unauthed. */
export type GhUserLoginResolver = () => Promise<string | null>;

/**
 * Optional event-loop pressure gate for periodic scanner ticks (issue #1785).
 * When `shouldSkipTick` returns true the next interval body is skipped so the
 * loop can serve terminal I/O. On-demand paths (`refreshTaskState`,
 * `processEventsImmediate`, `processTaskPrompt`) are never gated.
 */
export interface NonCriticalTickPauseHook {
  shouldSkipTick(): boolean;
  /** Record one skipped tick for the process-lifetime pause metric. */
  recordPause(timerName: string): void;
}

/** Public operator snapshot of GitHub scanner liveness (issue #1947). */
export interface GitHubScannerStatusSnapshot {
  active: boolean;
  /** Remaining ms until state-fetch rate-limit backoff clears (0 when not limited). */
  stateFetchBackoffMs: number;
  /** Remaining ms until repo-health rate-limit backoff clears (0 when not limited). */
  repoHealthBackoffMs: number;
  /** Number of PR/issue references currently tracked in the state store. */
  trackedRefCount: number;
}

export interface GitHubScannerDeps {
  taskStore: TaskStore;
  stateStore: GitHubStateStore;
  fetcher: GitHubFetcher;
  config: GitHubScannerConfig;
  onChanges: (taskId: string, changes: GitHubStateChange[]) => void;
  /** Called when state is fetched for the first time (even with no changes). */
  onStateUpdate?: (taskId: string) => void;
  /**
   * Batch fetch for repo-wide stats. When omitted the third interval is not
   * armed and `getRepoHealthSnapshot()` returns an empty map. Bypasses the
   * circuit breaker by design — failures are idempotent and one whole-batch
   * miss costs only one GraphQL point.
   */
  repoHealthFetcher?: RepoHealthFetcher;
  /** Resolves the GitHub login used to scope "needs attention" PRs. Called once at start(). */
  ghUserLoginResolver?: GhUserLoginResolver;
  /** Called whenever the repo-health cache changes so the server can rebroadcast summaries. */
  onRepoHealthChanged?: () => void;
  /**
   * When event-loop delay p95 is elevated, skip the next periodic state-fetch /
   * repo-health tick (issue #1785). Fail-open when omitted.
   */
  nonCriticalTickPause?: NonCriticalTickPauseHook;
  /**
   * Called once each time start() succeeds (gh available, intervals armed).
   * The server uses it to re-track finished tasks' PRs after a restart (#3915).
   */
  onStarted?: () => void;
}

/** How long an open PR of a finished task keeps being polled (issue #3915). */
const FINISHED_TASK_OPEN_PR_POLL_MS = 24 * 60 * 60 * 1000;
/** How long a re-tracked reference is retried before the scanner gives up on it. */
const QUIET_REF_RETRY_MS = 60 * 60 * 1000;
/** Most re-tracked references fetched in one batch. */
const QUIET_REF_BATCH = 25;

function quietKey(ref: Pick<GitHubReference, 'taskId' | 'type' | 'owner' | 'repo' | 'number'>): string {
  return `${ref.taskId}:${ref.type}:${ref.owner}/${ref.repo}#${ref.number}`;
}

/**
 * GitHubScannerService orchestrates periodic reference extraction and state fetching.
 * It is wired into the server and runs on intervals.
 */
export class GitHubScannerService {
  private taskStore: TaskStore;
  private stateStore: GitHubStateStore;
  private fetcher: GitHubFetcher;
  private config: GitHubScannerConfig;
  private onChanges: (taskId: string, changes: GitHubStateChange[]) => void;
  private onStateUpdate?: (taskId: string) => void;
  private repoHealthFetcher?: RepoHealthFetcher;
  private ghUserLoginResolver?: GhUserLoginResolver;
  private ghUserLogin: string | null = null;
  private onRepoHealthChanged?: () => void;
  private nonCriticalTickPause?: NonCriticalTickPauseHook;
  private onStarted?: () => void;

  private scanInterval: ReturnType<typeof setInterval> | null = null;
  private fetchInterval: ReturnType<typeof setInterval> | null = null;
  private repoHealthInterval: ReturnType<typeof setInterval> | null = null;
  private ghAvailable = false;
  private fetching = false;
  private repoHealthInflight = false;
  private stateFetchRateLimitedUntilMs = 0;
  private repoHealthRateLimitedUntilMs = 0;
  /** Generation counter — incremented on stop/reconfigure to cancel orphaned fetches. */
  private generation = 0;
  /** Bumped by every start() and stop(), so a start() still awaiting `gh` can tell it was superseded. */
  private startEpoch = 0;

  /** Repo-health cache: project id (`github.com/owner/repo`) → ProjectRepoHealth (view-model shape). */
  private repoHealth = new Map<string, ProjectRepoHealth>();
  /** The set of project ids the next repo-health tick should fetch (push-fed). */
  private trackedRepos = new Set<string>();

  // Cache: cwd → { owner, repo }
  private ownerRepoCache = new Map<string, { owner: string; repo: string } | null>();

  // Track which task prompts have been scanned to avoid re-scanning
  private scannedPrompts = new Set<string>();

  /**
   * References added by trackReferences() that have not been fetched yet
   * (issue #3915). They stay due on every state tick until one fetch lands,
   * and that first fetch only stores state: it raises no change or alert,
   * because it reports old news (a review thread from last week), not a change.
   * Value: when to give up on a reference GitHub never answers for.
   */
  private quietRefs = new Map<string, number>();

  constructor(deps: GitHubScannerDeps) {
    this.taskStore = deps.taskStore;
    this.stateStore = deps.stateStore;
    this.fetcher = deps.fetcher;
    this.config = deps.config;
    this.onChanges = deps.onChanges;
    this.onStateUpdate = deps.onStateUpdate;
    this.repoHealthFetcher = deps.repoHealthFetcher;
    this.ghUserLoginResolver = deps.ghUserLoginResolver;
    this.onRepoHealthChanged = deps.onRepoHealthChanged;
    this.nonCriticalTickPause = deps.nonCriticalTickPause;
    this.onStarted = deps.onStarted;
  }

  /**
   * If the non-critical pause gate says the event loop is elevated, record a
   * pause metric and return true so the caller skips this interval body.
   * Fail-open when the gate is not wired.
   */
  private shouldSkipPeriodicTick(timerName: string): boolean {
    const gate = this.nonCriticalTickPause;
    if (!gate?.shouldSkipTick()) return false;
    gate.recordPause(timerName);
    return true;
  }

  /** Start the periodic scanner. Idempotent — stops first if already running. Returns false if gh is not available. */
  async start(): Promise<boolean> {
    // Idempotent: stop existing intervals before starting
    if (this.scanInterval || this.fetchInterval) {
      this.stop();
    }

    // The two awaits below can take seconds (`gh auth status`, retried). A
    // stop() or a newer start() that lands meanwhile bumps `startEpoch`; this
    // start must then give up instead of arming timers nobody can clear.
    const epoch = ++this.startEpoch;

    const ghAvailable = await this.fetcher.isAvailable();
    if (epoch !== this.startEpoch) return false;
    this.ghAvailable = ghAvailable;
    if (!this.ghAvailable) {
      console.warn('GitHub awareness disabled: gh CLI not authenticated. Run: gh auth login');
      return false;
    }

    // Resolve the authenticated login once for scoping "needs attention" lists.
    if (this.ghUserLoginResolver) {
      let resolvedLogin: string | null = null;
      try {
        resolvedLogin = await this.ghUserLoginResolver();
      } catch {
        resolvedLogin = null;
      }
      // Check before writing: a superseded start must not replace the login a
      // newer start resolved.
      if (epoch !== this.startEpoch) return false;
      this.ghUserLogin = resolvedLogin;
      if (this.ghUserLogin) {
        console.log(`[github] resolved login: ${this.ghUserLogin}`);
      }
    }

    console.log('GitHub PR awareness enabled (polling every', this.config.stateFetchIntervalMs / 1000, 's)');

    // Reference extraction runs on its own interval
    this.scanInterval = setInterval(() => {
      this.scanForReferences();
    }, this.config.referenceExtractionIntervalMs);

    // State fetching runs on its own interval
    this.fetchInterval = setInterval(() => {
      void this.fetchAllStates();
    }, this.config.stateFetchIntervalMs);

    if (this.repoHealthFetcher) {
      this.repoHealthInterval = setInterval(() => {
        void this.repoHealthTick();
      }, REPO_HEALTH_INTERVAL_MS);
      // Kick an immediate first fetch so the drawer is populated before the first 10-min interval elapses.
      void this.repoHealthTick();
    }

    this.onStarted?.();
    return true;
  }

  /**
   * Track references found outside the event stream and fetch the new ones
   * once. Used for finished tasks' PRs read back from their persisted
   * completion digest (issue #3915): this store is in memory, so a restart
   * empties it, and a finished task emits no event that would refill it.
   */
  async trackReferences(refs: GitHubReference[]): Promise<void> {
    if (!this.ghAvailable) return;
    const added = refs.filter((ref) => this.stateStore.addReference(ref));
    for (const ref of added) this.quietRefs.set(quietKey(ref), Date.now() + QUIET_REF_RETRY_MS);
    // In small batches: the fetch is one GraphQL query per repository, and a
    // week of finished tasks can hold hundreds of PRs. A batch skipped while
    // another fetch runs or during a rate-limit backoff is picked up by the
    // periodic tick (isRefreshEligible), a few at a time.
    for (let i = 0; i < added.length; i += QUIET_REF_BATCH) {
      await this.fetchReferences(added.slice(i, i + QUIET_REF_BATCH));
    }
  }

  /** Stop all periodic scanning. Increments generation to cancel in-flight fetches. */
  stop(): void {
    this.generation++;
    this.startEpoch++;
    if (this.scanInterval) {
      clearInterval(this.scanInterval);
      this.scanInterval = null;
    }
    if (this.fetchInterval) {
      clearInterval(this.fetchInterval);
      this.fetchInterval = null;
    }
    if (this.repoHealthInterval) {
      clearInterval(this.repoHealthInterval);
      this.repoHealthInterval = null;
    }
  }

  /**
   * Reconfigure the scanner with new settings.
   * Preserves ownerRepoCache, scannedPrompts, and stateStore, while trimming
   * scanner caches to any newly configured limits.
   * Restarts intervals if currently running.
   */
  reconfigure(partial: Partial<GitHubScannerConfig>): void {
    this.config = { ...this.config, ...partial };
    trimMapToLimit(this.ownerRepoCache, this.cacheLimit(this.config.maxOwnerRepoCacheEntries));
    trimSetToLimit(this.scannedPrompts, this.cacheLimit(this.config.maxScannedPromptCacheEntries));
    // If running, restart intervals with new config
    if (this.scanInterval || this.fetchInterval) {
      this.stop();
      // Re-arm intervals without re-checking gh availability (already known)
      if (this.ghAvailable) {
        console.log('GitHub PR awareness reconfigured (polling every', this.config.stateFetchIntervalMs / 1000, 's)');
        this.scanInterval = setInterval(() => {
          this.scanForReferences();
        }, this.config.referenceExtractionIntervalMs);
        this.fetchInterval = setInterval(() => {
          void this.fetchAllStates();
        }, this.config.stateFetchIntervalMs);
        if (this.repoHealthFetcher) {
          this.repoHealthInterval = setInterval(() => {
            void this.repoHealthTick();
          }, REPO_HEALTH_INTERVAL_MS);
        }
      }
    }
  }

  /** Whether the gh CLI is available and scanning is active. */
  isActive(): boolean {
    return this.ghAvailable && this.scanInterval !== null;
  }

  /**
   * Operator/API snapshot of scanner liveness, remaining rate-limit backoff,
   * and tracked PR/issue reference count (issue #1947).
   */
  getStatusSnapshot(): GitHubScannerStatusSnapshot {
    const now = Date.now();
    return {
      active: this.isActive(),
      stateFetchBackoffMs: Math.max(0, this.stateFetchRateLimitedUntilMs - now),
      repoHealthBackoffMs: Math.max(0, this.repoHealthRateLimitedUntilMs - now),
      trackedRefCount: this.stateStore.getAllReferences().length,
    };
  }

  /** Get the state store (for API endpoints). */
  getStateStore(): GitHubStateStore {
    return this.stateStore;
  }

  /** Refresh GitHub references for one task on demand. Used by click-time coordinator checks. */
  async refreshTaskState(taskId: string): Promise<void> {
    if (!this.ghAvailable) return;
    await this.processTaskPrompt(taskId);
    await this.fetchReferences(this.stateStore.getReferences(taskId));
  }

  /**
   * Process events from an agent — called on every hook event.
   * Does a quick regex-only scan for immediate reference detection.
   */
  async processEventsImmediate(agentId: string, events: AgentEvent[], taskId: string): Promise<void> {
    if (!this.ghAvailable) return;

    const ownerRepo = await this.resolveOwnerRepo(agentId, taskId);
    const refs = extractRefsFromEvents(events, ownerRepo?.owner, ownerRepo?.repo);
    const ghRefs = toGitHubReferences(refs, agentId, taskId);
    // Issue #3678: what this task pushed or opened, so delivery attribution can
    // tell its own PR from one it only reviewed, commented on or merged.
    this.stateStore.recordAuthorship(taskId, extractAuthorshipFromEvents(events, ownerRepo?.owner, ownerRepo?.repo));

    const newRefs: GitHubReference[] = [];
    for (const ref of ghRefs) {
      if (this.stateStore.addReference(ref)) {
        newRefs.push(ref);
        if (ref.type === 'pr') {
          // Only infer projectId from PR references if not already set explicitly (e.g., by playbook launch)
          const task = this.taskStore.getTask(taskId);
          if (task && !task.projectId) {
            this.taskStore.setProjectId(taskId, `github.com/${ref.owner}/${ref.repo}`.toLowerCase());
          }
        }
        console.log(`GitHub: detected ${ref.type} ${ref.owner}/${ref.repo}#${ref.number} from ${agentId}`);
      }
    }

    // If we found new refs, trigger an immediate fetch
    if (newRefs.length > 0) {
      void this.fetchReferences(newRefs);
    }
  }

  /**
   * Scan a task's prompt text for issue/PR references.
   * Called at task creation time to detect references like "fix issue #18" or "resolve #42".
   */
  async processTaskPrompt(taskId: string): Promise<void> {
    if (!this.ghAvailable) return;
    if (this.scannedPrompts.has(taskId)) {
      this.scannedPrompts.delete(taskId);
      this.scannedPrompts.add(taskId);
      return;
    }

    const task = this.taskStore.getTask(taskId);
    if (!task) return;
    this.scannedPrompts.add(taskId);
    trimSetToLimit(this.scannedPrompts, this.cacheLimit(this.config.maxScannedPromptCacheEntries));

    const ownerRepo = await this.resolveOwnerRepoFromCwd(task.cwd);
    const refs = extractRefsFromPrompt(task.prompt);

    // Fill in owner/repo from git remote for refs that don't have it
    const allExtracted = refs.map((ref) => ({
      ...ref,
      owner: ref.owner ?? ownerRepo?.owner,
      repo: ref.repo ?? ownerRepo?.repo,
    }));
    const fullRefs = toGitHubReferences(allExtracted, 'prompt', taskId);

    const newRefs: GitHubReference[] = [];
    for (const ref of fullRefs) {
      if (this.stateStore.addReference(ref)) {
        newRefs.push(ref);
        console.log(`GitHub: detected ${ref.type} ${ref.owner}/${ref.repo}#${ref.number} from task prompt`);
      }
    }

    if (newRefs.length > 0) {
      void this.fetchReferences(newRefs);
    }
  }

  /** Scan all active tasks for GitHub references. */
  private scanForReferences(): void {
    // For Phase 1, the event-driven processEventsImmediate handles most detection.
    // This periodic scan is a safety net / will be the entry point for Haiku in Phase 2.
  }

  /**
   * Fetch current state for all refresh-eligible references and emit changes.
   *
   * A merged PR is already a terminal GitHub object, so refetching it cannot
   * change the dashboard. The same is true of a completed, cancelled, or
   * terminated task: its GitHub tab should keep the last-known PR/issue
   * snapshot, but the poller should stop paying for updates that nobody
   * will act on. Rows stay in the store until delete/clear-completed.
   */
  private async fetchAllStates(): Promise<void> {
    // Issue #1785: under elevated event-loop delay, skip the periodic batch
    // so background GraphQL/gh work does not compete with terminal I/O.
    if (this.shouldSkipPeriodicTick('github-state-fetch')) return;
    const refs = this.stateStore.getAllReferences().filter((ref) => this.isRefreshEligible(ref));
    // Re-tracked refs still waiting for their first fetch ride along a few at a
    // time, so they never swell the live tasks' query past its timeout.
    let quiet = 0;
    await this.fetchReferences(refs.filter((ref) => !this.quietRefs.has(quietKey(ref)) || quiet++ < QUIET_REF_BATCH));
  }

  private isRefreshEligible(ref: GitHubReference): boolean {
    const quietUntil = this.quietRefs.get(quietKey(ref));
    if (quietUntil !== undefined) {
      if (Date.now() < quietUntil) return true;
      this.quietRefs.delete(quietKey(ref));
    }
    const prState = ref.type === 'pr' ? this.stateStore.getPRState(ref) : null;
    if (prState?.status === 'merged') {
      return false;
    }
    const task = this.taskStore.getTask(ref.taskId);
    // Missing task stays eligible: refs can appear before the task row is
    // visible (prompt scan / tests seed synthetic ids). Delete paths must
    // call removeTask so a gone record does not leave an orphan poll.
    if (!task || !isTerminalStatus(task.status)) return true;
    // A worker often merges its PR and finishes before the next poll, which
    // would leave the finished task's PR "open" for good. Keep polling an
    // open PR for a day after the task finished, until it merges or closes
    // (issue #3915: the completed row shows where the change is).
    return (prState?.status === 'open' || prState?.status === 'draft')
      && task.finishedAt !== undefined
      && Date.now() - new Date(task.finishedAt).getTime() < FINISHED_TASK_OPEN_PR_POLL_MS;
  }

  /** Fetch current state for the provided references and emit changes. */
  private async fetchReferences(refs: GitHubReference[]): Promise<void> {
    const now = Date.now();
    if (now < this.stateFetchRateLimitedUntilMs) {
      console.warn(`[github] state fetch skipped during rate-limit backoff (${this.stateFetchRateLimitedUntilMs - now}ms remaining)`);
      return;
    }
    // Prevent concurrent fetches — if one is already running, skip
    if (this.fetching) return;
    this.fetching = true;
    const gen = this.generation;

    try {
      const uniqueRefs = dedupeRefs(refs);
      if (uniqueRefs.length === 0) return;

      if (this.fetcher.fetchStates) {
        try {
          const batch = await this.fetcher.fetchStates(uniqueRefs);
          if (this.generation !== gen) return;

          if (batch.rateLimit) {
            this.deferStateFetches(batch.rateLimit);
          }

          for (const current of batch.prs) {
            this.applyPRState(current);
          }
          for (const current of batch.issues) {
            this.applyIssueState(current);
          }
        } catch (err) {
          console.error('GitHub: error fetching batched state:', err);
        }
        return;
      }

      for (const ref of uniqueRefs) {
        if (this.generation !== gen) return;
        try {
          if (ref.type === 'pr') {
            const current = await this.fetcher.fetchPRState(ref);
            if (!current || this.generation !== gen) continue;
            this.applyPRState(current);
          } else {
            const current = await this.fetcher.fetchIssueState(ref);
            if (!current || this.generation !== gen) continue;
            this.applyIssueState(current);
          }
        } catch (err) {
          console.error(`GitHub: error fetching ${ref.type} ${ref.owner}/${ref.repo}#${ref.number}:`, err);
        }
      }
    } finally {
      this.fetching = false;
    }
  }

  private applyPRState(current: GitHubPRState): void {
    if (this.quietRefs.delete(quietKey(current.ref))) {
      this.stateStore.updatePRState(current);
      this.onStateUpdate?.(current.ref.taskId);
      return;
    }
    const prev = this.stateStore.updatePRState(current);
    const changes = diffPRState(prev, current);
    this.emitStateResult(current.ref.taskId, changes, !prev);
  }

  private applyIssueState(current: GitHubIssueState): void {
    const prev = this.stateStore.updateIssueState(current);
    const changes = diffIssueState(prev, current);
    this.emitStateResult(current.ref.taskId, changes, !prev);
  }

  private emitStateResult(taskId: string, changes: GitHubStateChange[], firstFetch: boolean): void {
    if (changes.length > 0) {
      for (const change of changes) {
        this.stateStore.addChange(taskId, change);
      }
      this.onChanges(taskId, changes);
    } else if (firstFetch) {
      // First fetch — no changes but notify so frontend gets the initial state
      this.onStateUpdate?.(taskId);
    }
  }

  /**
   * Update the set of project ids the next repo-health tick should fetch.
   * Pushed from the server's broadcastProjectSummaries path; the scanner does
   * not query presentation state itself. Ids that fail safe-validation are
   * silently dropped here so the batch never poisons.
   */
  setTrackedGithubRepos(projectIds: ReadonlyArray<string>): void {
    const next = new Set<string>();
    for (const id of projectIds) {
      if (isSafeGithubProjectId(id)) next.add(id);
    }
    // If any new repo appeared in the set, kick a tick so the drawer
    // doesn't have to wait up to 10 min for its first data.
    let hasNew = false;
    for (const id of next) {
      if (!this.trackedRepos.has(id)) { hasNew = true; break; }
    }
    this.trackedRepos = next;
    if (hasNew && this.repoHealthFetcher && this.ghAvailable) {
      void this.repoHealthTick();
    }
  }

  /** Read-only view of the current repo-health cache. Passed to project-summary computation. */
  getRepoHealthSnapshot(): ReadonlyMap<string, ProjectRepoHealth> {
    return this.repoHealth;
  }

  /** Visible for tests. */
  isRepoHealthInflight(): boolean {
    return this.repoHealthInflight;
  }

  /**
   * One periodic batch fetch. Returns silently when no fetcher is wired or
   * no repos are tracked. Re-entrant calls are skipped; a 60 s watchdog
   * guarantees the inflight flag never sticks.
   */
  private async repoHealthTick(): Promise<void> {
    if (!this.repoHealthFetcher) return;
    if (this.repoHealthInflight) return;
    // Issue #1785: skip the batch under elevated event-loop delay (fail open).
    if (this.shouldSkipPeriodicTick('github-repo-health')) return;
    const now = Date.now();
    if (now < this.repoHealthRateLimitedUntilMs) {
      console.warn(`[github] repo-health tick skipped during rate-limit backoff (${this.repoHealthRateLimitedUntilMs - now}ms remaining)`);
      return;
    }
    if (this.trackedRepos.size === 0) {
      if (this.repoHealth.size > 0) {
        this.repoHealth = new Map();
        this.onRepoHealthChanged?.();
      }
      return;
    }

    this.repoHealthInflight = true;
    const watchdog = setTimeout(() => {
      console.warn('[github] repo-health tick watchdog fired; clearing inflight flag');
      this.repoHealthInflight = false;
    }, REPO_HEALTH_WATCHDOG_MS);
    watchdog.unref?.();

    try {
      const batch: Array<{ projectId: string; owner: string; repo: string }> = [];
      for (const id of this.trackedRepos) {
        const parsed = projectIdToOwnerRepo(id);
        if (parsed) batch.push({ projectId: id, owner: parsed.owner, repo: parsed.repo });
      }
      if (batch.length === 0) return;

      const fresh = await this.repoHealthFetcher(batch, this.ghUserLogin);
      if (isGitHubRateLimit(fresh)) {
        this.deferRepoHealthFetches(fresh);
        return;
      }
      if (fresh === null) return; // whole-batch failure — preserve previous cache
      const freshMap = fresh instanceof Map ? fresh : fresh.repoHealth;
      if (!(fresh instanceof Map) && fresh.rateLimit) {
        this.deferRepoHealthFetches(fresh.rateLimit);
      }

      // Eviction-race fix: re-read the tracked set at write time and only
      // commit entries for repos still in it.
      const currentTracked = this.trackedRepos;
      const next = new Map<string, ProjectRepoHealth>();
      for (const [projectId, prev] of this.repoHealth) {
        if (!currentTracked.has(projectId)) continue;
        if (freshMap.has(projectId)) continue; // about to overwrite
        next.set(projectId, prev);
      }
      for (const [projectId, entry] of freshMap) {
        if (!currentTracked.has(projectId)) continue;
        next.set(projectId, entry);
      }
      this.repoHealth = next;
      this.onRepoHealthChanged?.();
    } catch (err) {
      console.warn('[github] repo-health tick error:', err instanceof Error ? err.message : String(err));
    } finally {
      clearTimeout(watchdog);
      this.repoHealthInflight = false;
    }
  }

  private deferStateFetches(rateLimit: GitHubRateLimit): void {
    const retryAt = Date.now() + rateLimit.retryAfterMs;
    this.stateFetchRateLimitedUntilMs = Math.max(this.stateFetchRateLimitedUntilMs, retryAt);
    console.warn(`[github] state fetch rate-limited; retrying after ${rateLimit.retryAfterMs}ms: ${rateLimit.message}`);
  }

  private deferRepoHealthFetches(rateLimit: GitHubRateLimit): void {
    const retryAt = Date.now() + rateLimit.retryAfterMs;
    this.repoHealthRateLimitedUntilMs = Math.max(this.repoHealthRateLimitedUntilMs, retryAt);
    console.warn(`[github] repo-health rate-limited; retrying after ${rateLimit.retryAfterMs}ms: ${rateLimit.message}`);
  }

  /** Resolve owner/repo for a task from its working directory. */
  private async resolveOwnerRepo(agentId: string, taskId: string): Promise<{ owner: string; repo: string } | null> {
    const task = this.taskStore.getTask(taskId);
    if (!task) return null;
    return this.resolveOwnerRepoFromCwd(task.cwd);
  }

  /** Resolve owner/repo from a working directory path. */
  private async resolveOwnerRepoFromCwd(cwd: string): Promise<{ owner: string; repo: string } | null> {
    if (this.ownerRepoCache.has(cwd)) {
      const cached = this.ownerRepoCache.get(cwd) ?? null;
      this.ownerRepoCache.delete(cwd);
      this.ownerRepoCache.set(cwd, cached);
      return cached;
    }

    const result = await this.fetcher.inferOwnerRepo(cwd);
    this.ownerRepoCache.set(cwd, result);
    trimMapToLimit(this.ownerRepoCache, this.cacheLimit(this.config.maxOwnerRepoCacheEntries));
    return result;
  }

  private cacheLimit(value: number): number {
    if (!Number.isFinite(value) || value < 1) return 1;
    return Math.floor(value);
  }
}

function isGitHubRateLimit(value: unknown): value is GitHubRateLimit {
  return typeof value === 'object'
    && value !== null
    && (value as { kind?: unknown }).kind === 'rate-limited'
    && typeof (value as { retryAfterMs?: unknown }).retryAfterMs === 'number';
}

function dedupeRefs(refs: GitHubReference[]): GitHubReference[] {
  const seen = new Set<string>();
  const unique: GitHubReference[] = [];
  for (const ref of refs) {
    const key = `${ref.taskId}:${ref.type}:${ref.owner}/${ref.repo}#${ref.number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(ref);
  }
  return unique;
}

function trimMapToLimit<K, V>(map: Map<K, V>, limit: number): void {
  while (map.size > limit) {
    const oldest = map.keys().next();
    if (oldest.done) return;
    map.delete(oldest.value);
  }
}

function trimSetToLimit<T>(set: Set<T>, limit: number): void {
  while (set.size > limit) {
    const oldest = set.values().next();
    if (oldest.done) return;
    set.delete(oldest.value);
  }
}
