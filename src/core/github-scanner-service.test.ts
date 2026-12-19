import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GitHubScannerService } from './github-scanner-service.js';
import { GitHubStateStore } from './github-state-store.js';
import { TaskStore } from './tasks.js';
import { DEFAULT_GITHUB_SCANNER_CONFIG } from './github-types.js';
import type { GitHubFetcher, GitHubIssueState, GitHubPRState, GitHubReference } from './github-types.js';
import type { AgentEvent } from './types.js';

function createMockFetcher(available = true): GitHubFetcher {
  return {
    isAvailable: vi.fn().mockResolvedValue(available),
    inferOwnerRepo: vi.fn().mockResolvedValue(null),
    fetchPRState: vi.fn().mockResolvedValue(null),
    fetchIssueState: vi.fn().mockResolvedValue(null),
  };
}

/** The login the scanner scopes repo-health queries to; it has no public reader. */
function resolvedLoginOf(scanner: GitHubScannerService): string | null {
  return (scanner as unknown as { ghUserLogin: string | null }).ghUserLogin;
}

describe('GitHubScannerService', () => {
  let taskStore: TaskStore;
  let stateStore: GitHubStateStore;
  let onChanges: ReturnType<typeof vi.fn>;
  let scanner: GitHubScannerService | null;

  beforeEach(() => {
    vi.useFakeTimers();
    taskStore = new TaskStore();
    stateStore = new GitHubStateStore();
    onChanges = vi.fn();
    scanner = null;
  });

  afterEach(() => {
    scanner?.stop();
    vi.useRealTimers();
  });

  describe('start()', () => {
    it('returns false when gh CLI is unavailable', async () => {
      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher: createMockFetcher(false),
        config: DEFAULT_GITHUB_SCANNER_CONFIG,
        onChanges,
      });
      const result = await scanner.start();
      expect(result).toBe(false);
      expect(scanner.isActive()).toBe(false);
    });

    it('returns true when gh CLI is available', async () => {
      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher: createMockFetcher(true),
        config: DEFAULT_GITHUB_SCANNER_CONFIG,
        onChanges,
      });
      const result = await scanner.start();
      expect(result).toBe(true);
      expect(scanner.isActive()).toBe(true);
    });

    it('is idempotent — calling start twice does not double intervals', async () => {
      const fetcher = createMockFetcher(true);
      // Pre-seed a PR reference so fetchPRState gets called on each tick
      stateStore.addReference({
        type: 'pr', owner: 'test', repo: 'repo', number: 1,
        url: 'https://github.com/test/repo/pull/1',
        taskId: 'task-1', detectedAt: new Date(), detectedFrom: 'agent-1',
      });
      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: { ...DEFAULT_GITHUB_SCANNER_CONFIG, stateFetchIntervalMs: 1000, referenceExtractionIntervalMs: 5000 },
        onChanges,
      });
      await scanner.start();
      await scanner.start(); // should stop + restart, not double
      expect(scanner.isActive()).toBe(true);

      // Advance by one interval tick — if intervals doubled, fetchPRState would fire twice
      (fetcher.fetchPRState as ReturnType<typeof vi.fn>).mockClear();
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetcher.fetchPRState).toHaveBeenCalledTimes(1);
    });
  });

  describe('onStarted and trackReferences() (issue #3915)', () => {
    const finishedRef: GitHubReference = {
      type: 'pr', owner: 'test', repo: 'repo', number: 7,
      url: 'https://github.com/test/repo/pull/7',
      taskId: 'task-done', detectedAt: new Date(), detectedFrom: 'completion-digest',
    };

    it('calls onStarted only when gh is available', async () => {
      const onStarted = vi.fn();
      scanner = new GitHubScannerService({
        taskStore, stateStore, fetcher: createMockFetcher(false), config: DEFAULT_GITHUB_SCANNER_CONFIG, onChanges, onStarted,
      });
      await scanner.start();
      expect(onStarted).not.toHaveBeenCalled();

      scanner = new GitHubScannerService({
        taskStore, stateStore, fetcher: createMockFetcher(true), config: DEFAULT_GITHUB_SCANNER_CONFIG, onChanges, onStarted,
      });
      await scanner.start();
      expect(onStarted).toHaveBeenCalledTimes(1);
    });

    it('tracks a finished task\'s PR and fetches it once, and does not refetch a known reference', async () => {
      const fetcher = createMockFetcher(true);
      scanner = new GitHubScannerService({ taskStore, stateStore, fetcher, config: DEFAULT_GITHUB_SCANNER_CONFIG, onChanges });
      await scanner.start();

      await scanner.trackReferences([finishedRef]);
      expect(stateStore.getReferences('task-done')).toHaveLength(1);
      expect(fetcher.fetchPRState).toHaveBeenCalledTimes(1);

      await scanner.trackReferences([finishedRef]);
      expect(fetcher.fetchPRState).toHaveBeenCalledTimes(1);
    });

    it('stores the first fetch of a re-tracked ref without raising changes', async () => {
      const fetcher = createMockFetcher(true);
      const onStateUpdate = vi.fn();
      const old: GitHubPRState = {
        ref: finishedRef, title: 'old', status: 'merged', mergeable: 'UNKNOWN', author: 'dev', branch: 'b', baseBranch: 'staging',
        reviewDecision: 'changes_requested', reviewers: [],
        unresolvedThreads: [{ id: 't1', isResolved: false, author: 'bot', body: 'nit', createdAt: '2026-11-10T00:00:00Z' }],
        totalComments: 1, checks: [{ name: 'ci', status: 'completed', conclusion: 'failure' }], lastFetchedAt: new Date(),
      };
      (fetcher.fetchPRState as ReturnType<typeof vi.fn>).mockResolvedValue(old);
      scanner = new GitHubScannerService({ taskStore, stateStore, fetcher, config: DEFAULT_GITHUB_SCANNER_CONFIG, onChanges, onStateUpdate });
      await scanner.start();

      await scanner.trackReferences([finishedRef]);

      expect(stateStore.getPRState(finishedRef)?.title).toBe('old');
      expect(onChanges).not.toHaveBeenCalled();
      expect(onStateUpdate).toHaveBeenCalledWith('task-done');
    });

    it('retries a re-tracked ref on the next tick when its first fetch was skipped', async () => {
      const fetcher = createMockFetcher(true);
      const done = { ...finishedRef };
      // A finished task: its refs are normally never polled.
      const task = taskStore.createTask({ prompt: 'p', cwd: '/tmp' });
      done.taskId = task.id;
      taskStore.startTask(task.id);
      taskStore.completeTask(task.id);
      (fetcher.fetchPRState as ReturnType<typeof vi.fn>).mockImplementation(async (ref: GitHubReference) => ({
        ref, title: 't', status: 'merged', mergeable: 'UNKNOWN', author: 'a', branch: 'b', baseBranch: 'staging',
        reviewDecision: null, reviewers: [], unresolvedThreads: [], totalComments: 0, checks: [], lastFetchedAt: new Date(),
      }));
      scanner = new GitHubScannerService({
        taskStore, stateStore, fetcher,
        config: { ...DEFAULT_GITHUB_SCANNER_CONFIG, stateFetchIntervalMs: 1000, referenceExtractionIntervalMs: 60_000 },
        onChanges,
      });
      await scanner.start();
      // Simulate a fetch in flight: the re-tracked ref's own fetch is skipped.
      (scanner as unknown as { fetching: boolean }).fetching = true;
      await scanner.trackReferences([done]);
      (scanner as unknown as { fetching: boolean }).fetching = false;
      expect(fetcher.fetchPRState).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1000);
      expect(fetcher.fetchPRState).toHaveBeenCalledTimes(1);
      expect(stateStore.getPRState(done)?.status).toBe('merged');

      // Fetched and merged: no further polling.
      await vi.advanceTimersByTimeAsync(3000);
      expect(fetcher.fetchPRState).toHaveBeenCalledTimes(1);
    });

    it('keeps polling an open PR of a task that just finished, but not a day later', async () => {
      const fetcher = createMockFetcher(true);
      const task = taskStore.createTask({ prompt: 'p', cwd: '/tmp' });
      taskStore.startTask(task.id);
      taskStore.completeTask(task.id);
      const openRef: GitHubReference = { ...finishedRef, number: 8, url: 'https://github.com/test/repo/pull/8', taskId: task.id, detectedFrom: 'agent-1' };
      stateStore.addReference(openRef);
      stateStore.updatePRState({
        ref: openRef, title: 't', status: 'open', mergeable: 'UNKNOWN', author: 'a', branch: 'b', baseBranch: 'staging',
        reviewDecision: null, reviewers: [], unresolvedThreads: [], totalComments: 0, checks: [], lastFetchedAt: new Date(),
      });
      scanner = new GitHubScannerService({
        taskStore, stateStore, fetcher,
        config: { ...DEFAULT_GITHUB_SCANNER_CONFIG, stateFetchIntervalMs: 1000, referenceExtractionIntervalMs: 60 * 60 * 1000 },
        onChanges,
      });
      await scanner.start();
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetcher.fetchPRState).toHaveBeenCalledTimes(1);

      (fetcher.fetchPRState as ReturnType<typeof vi.fn>).mockClear();
      vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetcher.fetchPRState).not.toHaveBeenCalled();
    });

    it('fetches re-tracked refs in batches of at most 25', async () => {
      const fetcher = createMockFetcher(true);
      fetcher.fetchStates = vi.fn().mockResolvedValue({ prs: [], issues: [] });
      scanner = new GitHubScannerService({ taskStore, stateStore, fetcher, config: DEFAULT_GITHUB_SCANNER_CONFIG, onChanges });
      await scanner.start();
      const many = Array.from({ length: 60 }, (_, i) => ({ ...finishedRef, number: 100 + i, url: `https://github.com/test/repo/pull/${100 + i}` }));

      await scanner.trackReferences(many);

      const sizes = (fetcher.fetchStates as ReturnType<typeof vi.fn>).mock.calls.map((c) => (c[0] as GitHubReference[]).length);
      expect(sizes).toEqual([25, 25, 10]);
    });

    function stalledScanner(fetcher: GitHubFetcher) {
      scanner = new GitHubScannerService({
        taskStore, stateStore, fetcher,
        config: { ...DEFAULT_GITHUB_SCANNER_CONFIG, stateFetchIntervalMs: 1000, referenceExtractionIntervalMs: 60 * 60 * 1000 },
        onChanges,
      });
      return scanner;
    }

    it('a periodic tick carries at most 25 re-tracked refs next to the live ones', async () => {
      const fetcher = createMockFetcher(true);
      fetcher.fetchStates = vi.fn().mockResolvedValue({ prs: [], issues: [] });
      const live: GitHubReference = { ...finishedRef, number: 1, taskId: 'task-live', detectedFrom: 'agent-1' };
      stateStore.addReference(live);
      const s = stalledScanner(fetcher);
      await s.start();
      // Their own fetch is skipped (another fetch in flight), so the tick must pick them up.
      (s as unknown as { fetching: boolean }).fetching = true;
      await s.trackReferences(Array.from({ length: 40 }, (_, i) => ({ ...finishedRef, number: 100 + i })));
      (s as unknown as { fetching: boolean }).fetching = false;

      await vi.advanceTimersByTimeAsync(1000);

      const batch = (fetcher.fetchStates as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as GitHubReference[];
      expect(batch.filter((r) => r.taskId === 'task-done')).toHaveLength(25);
      expect(batch).toContainEqual(live);
    });

    it('gives up on a re-tracked ref GitHub never answers for after an hour', async () => {
      const fetcher = createMockFetcher(true);
      fetcher.fetchStates = vi.fn().mockResolvedValue({ prs: [], issues: [] });
      const task = taskStore.createTask({ prompt: 'p', cwd: '/tmp' });
      taskStore.startTask(task.id);
      taskStore.completeTask(task.id);
      const ref: GitHubReference = { ...finishedRef, taskId: task.id };
      const s = stalledScanner(fetcher);
      await s.start();
      await s.trackReferences([ref]);
      const calls = () => (fetcher.fetchStates as ReturnType<typeof vi.fn>).mock.calls.length;

      await vi.advanceTimersByTimeAsync(1000);
      const beforeExpiry = calls();
      expect(beforeExpiry).toBeGreaterThan(1);

      vi.setSystemTime(Date.now() + 61 * 60 * 1000);
      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(1000);
      // Past the hour the ref is no longer due; the store keeps no state for it.
      expect(calls()).toBe(beforeExpiry);
      expect(stateStore.getPRState(ref)).toBeNull();
    });

    it('does nothing before start (gh availability unknown)', async () => {
      const fetcher = createMockFetcher(true);
      scanner = new GitHubScannerService({ taskStore, stateStore, fetcher, config: DEFAULT_GITHUB_SCANNER_CONFIG, onChanges });
      await scanner.trackReferences([finishedRef]);
      expect(stateStore.getReferences('task-done')).toHaveLength(0);
      expect(fetcher.fetchPRState).not.toHaveBeenCalled();
    });
  });

  describe('stop()', () => {
    it('a stop() that lands while start() is still checking gh leaves no timers behind', async () => {
      let resolveAvailable!: (available: boolean) => void;
      const fetcher = createMockFetcher(true);
      fetcher.isAvailable = vi.fn(() => new Promise<boolean>((resolve) => { resolveAvailable = resolve; }));
      const onStarted = vi.fn();
      scanner = new GitHubScannerService({
        taskStore, stateStore, fetcher, config: DEFAULT_GITHUB_SCANNER_CONFIG, onChanges, onStarted,
      });

      const starting = scanner.start();
      scanner.stop();
      resolveAvailable(true);

      expect(await starting).toBe(false);
      expect(onStarted).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('a stop() that lands while start() is resolving the login leaves no timers and no login behind', async () => {
      let resolveLogin!: (login: string | null) => void;
      const onStarted = vi.fn();
      scanner = new GitHubScannerService({
        taskStore, stateStore, fetcher: createMockFetcher(true), config: DEFAULT_GITHUB_SCANNER_CONFIG, onChanges, onStarted,
        ghUserLoginResolver: () => new Promise<string | null>((resolve) => { resolveLogin = resolve; }),
      });

      const starting = scanner.start();
      // Let start() get past the gh availability check and into the login lookup.
      await vi.advanceTimersByTimeAsync(0);
      scanner.stop();
      resolveLogin('stale-login');

      expect(await starting).toBe(false);
      expect(onStarted).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(resolvedLoginOf(scanner)).toBeNull();
    });

    it('a superseded start() does not replace the login the newer start() resolved', async () => {
      const loginResolvers: Array<(login: string | null) => void> = [];
      scanner = new GitHubScannerService({
        taskStore, stateStore, fetcher: createMockFetcher(true), config: DEFAULT_GITHUB_SCANNER_CONFIG, onChanges,
        ghUserLoginResolver: () => new Promise<string | null>((resolve) => { loginResolvers.push(resolve); }),
      });

      const first = scanner.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(loginResolvers).toHaveLength(1);
      const second = scanner.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(loginResolvers).toHaveLength(2);
      loginResolvers[1]('current-login');
      expect(await second).toBe(true);
      loginResolvers[0]('stale-login');

      expect(await first).toBe(false);
      expect(resolvedLoginOf(scanner)).toBe('current-login');
      expect(vi.getTimerCount()).toBe(2);
    });

    it('two overlapping start() calls arm one set of timers, which stop() clears', async () => {
      const resolvers: Array<(available: boolean) => void> = [];
      const fetcher = createMockFetcher(true);
      fetcher.isAvailable = vi.fn(() => new Promise<boolean>((resolve) => { resolvers.push(resolve); }));
      scanner = new GitHubScannerService({
        taskStore, stateStore, fetcher, config: DEFAULT_GITHUB_SCANNER_CONFIG, onChanges,
      });

      const first = scanner.start();
      const second = scanner.start();
      for (const resolve of resolvers) resolve(true);

      expect(await first).toBe(false);
      expect(await second).toBe(true);
      expect(vi.getTimerCount()).toBe(2);
      scanner.stop();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('marks scanner as inactive', async () => {
      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher: createMockFetcher(true),
        config: DEFAULT_GITHUB_SCANNER_CONFIG,
        onChanges,
      });
      await scanner.start();
      expect(scanner.isActive()).toBe(true);
      scanner.stop();
      expect(scanner.isActive()).toBe(false);
    });
  });

  describe('getStatusSnapshot() (issue #1947)', () => {
    it('reports inactive with zero backoffs and zero tracked refs when idle', () => {
      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher: createMockFetcher(true),
        config: DEFAULT_GITHUB_SCANNER_CONFIG,
        onChanges,
      });
      expect(scanner.getStatusSnapshot()).toEqual({
        active: false,
        stateFetchBackoffMs: 0,
        repoHealthBackoffMs: 0,
        trackedRefCount: 0,
      });
    });

    it('reports active, tracked refs, and remaining state-fetch backoff after rate-limit', async () => {
      const fetcher = createMockFetcher(true);
      stateStore.addReference({
        type: 'pr', owner: 'test', repo: 'repo', number: 1,
        url: 'https://github.com/test/repo/pull/1',
        taskId: 'task-1', detectedAt: new Date(), detectedFrom: 'agent-1',
      });
      stateStore.addReference({
        type: 'issue', owner: 'test', repo: 'repo', number: 2,
        url: 'https://github.com/test/repo/issues/2',
        taskId: 'task-1', detectedAt: new Date(), detectedFrom: 'agent-1',
      });
      fetcher.fetchStates = vi.fn().mockResolvedValue({
        prs: [],
        issues: [],
        rateLimit: {
          kind: 'rate-limited',
          retryAfterMs: 5_000,
          message: 'RATE_LIMITED: API rate limit exceeded',
        },
      });

      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: { ...DEFAULT_GITHUB_SCANNER_CONFIG, stateFetchIntervalMs: 1000 },
        onChanges,
      });
      await scanner.start();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await vi.advanceTimersByTimeAsync(1000);

      const snap = scanner.getStatusSnapshot();
      expect(snap.active).toBe(true);
      expect(snap.trackedRefCount).toBe(2);
      expect(snap.stateFetchBackoffMs).toBe(5_000);
      expect(snap.repoHealthBackoffMs).toBe(0);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(scanner.getStatusSnapshot().stateFetchBackoffMs).toBe(3_000);
    });
  });

  describe('reconfigure()', () => {
    it('updates config and restarts intervals when running', async () => {
      const fetcher = createMockFetcher(true);
      // Pre-seed a PR reference so fetchPRState gets called on each tick
      stateStore.addReference({
        type: 'pr', owner: 'test', repo: 'repo', number: 1,
        url: 'https://github.com/test/repo/pull/1',
        taskId: 'task-1', detectedAt: new Date(), detectedFrom: 'agent-1',
      });
      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: { ...DEFAULT_GITHUB_SCANNER_CONFIG, stateFetchIntervalMs: 1000 },
        onChanges,
      });
      await scanner.start();
      expect(scanner.isActive()).toBe(true);

      // Reconfigure to a longer interval
      scanner.reconfigure({ stateFetchIntervalMs: 5000 });
      expect(scanner.isActive()).toBe(true);

      // Advance by the old interval (1000ms) — should NOT trigger a fetch
      // because the new 5000ms interval should be in effect
      (fetcher.fetchPRState as ReturnType<typeof vi.fn>).mockClear();
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetcher.fetchPRState).toHaveBeenCalledTimes(0);

      // Advance to the new interval (4000ms more, 5000ms total) — should trigger
      await vi.advanceTimersByTimeAsync(4000);
      expect(fetcher.fetchPRState).toHaveBeenCalledTimes(1);
    });

    it('updates config without starting when not running', async () => {
      const fetcher = createMockFetcher(true);
      stateStore.addReference({
        type: 'pr', owner: 'test', repo: 'repo', number: 1,
        url: 'https://github.com/test/repo/pull/1',
        taskId: 'task-1', detectedAt: new Date(), detectedFrom: 'agent-1',
      });
      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: { ...DEFAULT_GITHUB_SCANNER_CONFIG, stateFetchIntervalMs: 60_000 },
        onChanges,
      });
      // Not started — reconfigure should not start it
      scanner.reconfigure({ stateFetchIntervalMs: 2000 });
      expect(scanner.isActive()).toBe(false);

      // Now start — should use the reconfigured interval (2000ms)
      await scanner.start();
      (fetcher.fetchPRState as ReturnType<typeof vi.fn>).mockClear();

      // Advance by 1999ms — should NOT trigger yet
      await vi.advanceTimersByTimeAsync(1999);
      expect(fetcher.fetchPRState).toHaveBeenCalledTimes(0);

      // Advance 1 more ms to hit 2000ms — should trigger
      await vi.advanceTimersByTimeAsync(1);
      expect(fetcher.fetchPRState).toHaveBeenCalledTimes(1);
    });
  });

  describe('processEventsImmediate()', () => {
    function makePRRef(overrides?: Partial<GitHubReference>): GitHubReference {
      return {
        type: 'pr', owner: 'acme', repo: 'app', number: 99,
        url: 'https://github.com/acme/app/pull/99',
        taskId: 'task-1', detectedAt: new Date(), detectedFrom: 'agent-1',
        ...overrides,
      };
    }

    it('records the task\'s own git push and gh pr create as authorship evidence (issue #3678)', async () => {
      const fetcher = createMockFetcher(true);
      const task = taskStore.createTask({ prompt: 'do stuff', cwd: '/tmp' });
      (fetcher.inferOwnerRepo as ReturnType<typeof vi.fn>).mockResolvedValue({ owner: 'acme', repo: 'app' });
      scanner = new GitHubScannerService({
        taskStore, stateStore, fetcher, config: DEFAULT_GITHUB_SCANNER_CONFIG, onChanges,
      });
      await scanner.start();

      const events: AgentEvent[] = [
        { type: 'tool_use', sessionId: 'sess-1', toolName: 'Bash', toolInput: { command: 'git push -u origin fix-bug' }, toolUseId: 'p1' },
        {
          type: 'tool_result', sessionId: 'sess-1', toolName: 'Bash', toolUseId: 'p1',
          toolResponse: { stdout: '', stderr: 'To github.com:acme/app.git\n * [new branch]      fix-bug -> fix-bug\n' },
        },
        { type: 'tool_use', sessionId: 'sess-1', toolName: 'Bash', toolInput: { command: 'gh pr create --fill' }, toolUseId: 'p2' },
        { type: 'tool_result', sessionId: 'sess-1', toolName: 'Bash', toolUseId: 'p2', toolResponse: 'https://github.com/acme/app/pull/100\n' },
      ];
      await scanner.processEventsImmediate('agent-1', events, task.id);

      const pushed = { owner: 'acme', repo: 'app', number: 99, branch: 'fix-bug' };
      const created = { owner: 'acme', repo: 'app', number: 100 };
      expect(stateStore.authorshipOf(task.id, pushed)).toBe('self');
      expect(stateStore.authorshipOf(task.id, created)).toBe('self');
      expect(stateStore.authorshipOf('another-task', pushed)).toBe('other');
      expect(stateStore.authorshipOf('another-task', created)).toBe('other');
    });

    it('extracts a PR URL from tool_result events, adds reference, and triggers fetch', async () => {
      const fetcher = createMockFetcher(true);
      // Create a task so resolveOwnerRepo can look it up
      const task = taskStore.createTask({ prompt: 'do stuff', cwd: '/tmp' });
      // fetchPRState returns a valid state so we can verify onChanges
      const prState: GitHubPRState = {
        ref: makePRRef({ taskId: task.id }),
        title: 'Fix bug',
        status: 'open',
        mergeable: 'MERGEABLE',
        author: 'alice',
        branch: 'fix-bug',
        baseBranch: 'main',
        reviewDecision: null,
        reviewers: [],
        unresolvedThreads: [],
        totalComments: 0,
        checks: [],
        lastFetchedAt: new Date(),
      };
      (fetcher.fetchPRState as ReturnType<typeof vi.fn>).mockResolvedValue(prState);
      (fetcher.inferOwnerRepo as ReturnType<typeof vi.fn>).mockResolvedValue({ owner: 'acme', repo: 'app' });

      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: DEFAULT_GITHUB_SCANNER_CONFIG,
        onChanges,
      });
      await scanner.start();

      // Build the gh pr create tool_use/tool_result pair that contains a PR URL
      const events: AgentEvent[] = [
        {
          type: 'tool_use',
          sessionId: 'sess-1',
          toolName: 'Bash',
          toolInput: { command: 'gh pr create --title "Fix bug"' },
          toolUseId: 'tool-1',
        },
        {
          type: 'tool_result',
          sessionId: 'sess-1',
          toolName: 'Bash',
          toolResponse: 'Created PR https://github.com/acme/app/pull/99',
          toolUseId: 'tool-1',
        },
      ];

      await scanner.processEventsImmediate('agent-1', events, task.id);

      // Reference should be in the state store
      const refs = stateStore.getReferences(task.id);
      expect(refs).toHaveLength(1);
      expect(refs[0].owner).toBe('acme');
      expect(refs[0].repo).toBe('app');
      expect(refs[0].number).toBe(99);
      expect(taskStore.getTask(task.id)?.projectId).toBe('github.com/acme/app');

      // fetchPRState should have been called (immediate fetch triggered)
      // Need to flush the microtask queue for the void fetchAllStates() call
      await vi.advanceTimersByTimeAsync(0);
      expect(fetcher.fetchPRState).toHaveBeenCalled();
    });

    it('is a no-op when gh is not available', async () => {
      const fetcher = createMockFetcher(false);
      const task = taskStore.createTask({ prompt: 'do stuff', cwd: '/tmp' });
      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: DEFAULT_GITHUB_SCANNER_CONFIG,
        onChanges,
      });
      await scanner.start(); // returns false because gh unavailable

      const events: AgentEvent[] = [
        {
          type: 'tool_use',
          sessionId: 'sess-1',
          toolName: 'Bash',
          toolInput: { command: 'gh pr create --title "Fix bug"' },
          toolUseId: 'tool-1',
        },
        {
          type: 'tool_result',
          sessionId: 'sess-1',
          toolName: 'Bash',
          toolResponse: 'Created PR https://github.com/acme/app/pull/99',
          toolUseId: 'tool-1',
        },
      ];

      await scanner.processEventsImmediate('agent-1', events, task.id);

      // No reference should be added
      expect(stateStore.getReferences(task.id)).toHaveLength(0);
      expect(fetcher.fetchPRState).not.toHaveBeenCalled();
    });
  });

  describe('processTaskPrompt()', () => {
    it('extracts issue reference from prompt and adds it to stateStore', async () => {
      const fetcher = createMockFetcher(true);
      (fetcher.inferOwnerRepo as ReturnType<typeof vi.fn>).mockResolvedValue({ owner: 'acme', repo: 'app' });
      const task = taskStore.createTask({ prompt: 'fix issue #42', cwd: '/tmp' });

      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: DEFAULT_GITHUB_SCANNER_CONFIG,
        onChanges,
      });
      await scanner.start();

      await scanner.processTaskPrompt(task.id);

      const refs = stateStore.getReferences(task.id);
      expect(refs).toHaveLength(1);
      expect(refs[0].type).toBe('issue');
      expect(refs[0].number).toBe(42);
      expect(refs[0].owner).toBe('acme');
      expect(refs[0].repo).toBe('app');
    });

    it('is idempotent — second call for same taskId does not re-scan', async () => {
      const fetcher = createMockFetcher(true);
      (fetcher.inferOwnerRepo as ReturnType<typeof vi.fn>).mockResolvedValue({ owner: 'acme', repo: 'app' });
      const task = taskStore.createTask({ prompt: 'fix issue #42', cwd: '/tmp' });

      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: DEFAULT_GITHUB_SCANNER_CONFIG,
        onChanges,
      });
      await scanner.start();

      await scanner.processTaskPrompt(task.id);
      const refsAfterFirst = stateStore.getReferences(task.id);
      expect(refsAfterFirst).toHaveLength(1);

      // Call again — should not duplicate
      await scanner.processTaskPrompt(task.id);
      const refsAfterSecond = stateStore.getReferences(task.id);
      expect(refsAfterSecond).toHaveLength(1);

      // inferOwnerRepo should only be called once (prompt scan was skipped on 2nd call)
      expect(fetcher.inferOwnerRepo).toHaveBeenCalledTimes(1);
    });

    it('bounds prompt-scan and cwd owner/repo caches', async () => {
      const fetcher = createMockFetcher(true);
      (fetcher.inferOwnerRepo as ReturnType<typeof vi.fn>).mockImplementation(async () => ({ owner: 'acme', repo: 'app' }));
      const tasks = [
        taskStore.createTask({ prompt: 'fix issue #1', cwd: '/tmp/kookr-cache-1' }),
        taskStore.createTask({ prompt: 'fix issue #2', cwd: '/tmp/kookr-cache-2' }),
        taskStore.createTask({ prompt: 'fix issue #3', cwd: '/tmp/kookr-cache-3' }),
      ];

      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: {
          ...DEFAULT_GITHUB_SCANNER_CONFIG,
          maxScannedPromptCacheEntries: 2,
          maxOwnerRepoCacheEntries: 2,
        },
        onChanges,
      });
      await scanner.start();

      for (const task of tasks) {
        await scanner.processTaskPrompt(task.id);
      }
      expect(fetcher.inferOwnerRepo).toHaveBeenCalledTimes(3);

      await scanner.processTaskPrompt(tasks[2].id);
      expect(fetcher.inferOwnerRepo).toHaveBeenCalledTimes(3);

      await scanner.processTaskPrompt(tasks[0].id);
      expect(fetcher.inferOwnerRepo).toHaveBeenCalledTimes(4);
    });

    it('trims existing scanner caches when reconfigured to a lower cap', async () => {
      const fetcher = createMockFetcher(true);
      (fetcher.inferOwnerRepo as ReturnType<typeof vi.fn>).mockImplementation(async () => ({ owner: 'acme', repo: 'app' }));
      const tasks = [
        taskStore.createTask({ prompt: 'fix issue #1', cwd: '/tmp/kookr-cache-1' }),
        taskStore.createTask({ prompt: 'fix issue #2', cwd: '/tmp/kookr-cache-2' }),
        taskStore.createTask({ prompt: 'fix issue #3', cwd: '/tmp/kookr-cache-3' }),
      ];

      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: {
          ...DEFAULT_GITHUB_SCANNER_CONFIG,
          maxScannedPromptCacheEntries: 3,
          maxOwnerRepoCacheEntries: 3,
        },
        onChanges,
      });
      await scanner.start();

      for (const task of tasks) {
        await scanner.processTaskPrompt(task.id);
      }
      scanner.reconfigure({
        maxScannedPromptCacheEntries: 1,
        maxOwnerRepoCacheEntries: 1,
      });

      await scanner.processTaskPrompt(tasks[2].id);
      expect(fetcher.inferOwnerRepo).toHaveBeenCalledTimes(3);

      await scanner.processTaskPrompt(tasks[0].id);
      expect(fetcher.inferOwnerRepo).toHaveBeenCalledTimes(4);
    });

    it('is a no-op when gh is not available', async () => {
      const fetcher = createMockFetcher(false);
      const task = taskStore.createTask({ prompt: 'fix issue #42', cwd: '/tmp' });

      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: DEFAULT_GITHUB_SCANNER_CONFIG,
        onChanges,
      });
      await scanner.start();

      await scanner.processTaskPrompt(task.id);

      expect(stateStore.getReferences(task.id)).toHaveLength(0);
      expect(fetcher.inferOwnerRepo).not.toHaveBeenCalled();
    });
  });

  describe('fetchAllStates (via timer tick)', () => {
    function makePRRef(taskId: string, number: number): GitHubReference {
      return {
        type: 'pr', owner: 'acme', repo: 'app', number,
        url: `https://github.com/acme/app/pull/${number}`,
        taskId, detectedAt: new Date(), detectedFrom: 'agent-1',
      };
    }

    function makePRState(ref: GitHubReference): GitHubPRState {
      return {
        ref,
        title: `PR #${ref.number}`,
        status: 'open',
        mergeable: 'MERGEABLE',
        author: 'alice',
        branch: 'feature',
        baseBranch: 'main',
        reviewDecision: null,
        reviewers: [],
        unresolvedThreads: [],
        totalComments: 0,
        checks: [],
        lastFetchedAt: new Date(),
      };
    }

    function makeIssueRef(taskId: string, number: number): GitHubReference {
      return {
        type: 'issue', owner: 'acme', repo: 'app', number,
        url: `https://github.com/acme/app/issues/${number}`,
        taskId, detectedAt: new Date(), detectedFrom: 'agent-1',
      };
    }

    function makeIssueState(ref: GitHubReference): GitHubIssueState {
      return {
        ref,
        title: `Issue #${ref.number}`,
        status: 'open',
        author: 'alice',
        labels: [],
        commentCount: 0,
        lastFetchedAt: new Date(),
      };
    }

    it('uses batched fetchStates once per tick when the fetcher supports it', async () => {
      const fetcher = createMockFetcher(true);
      const prRef = makePRRef('task-1', 1);
      const issueRef = makeIssueRef('task-1', 2);
      stateStore.addReference(prRef);
      stateStore.addReference(issueRef);
      fetcher.fetchStates = vi.fn().mockResolvedValue({
        prs: [makePRState(prRef)],
        issues: [makeIssueState(issueRef)],
      });

      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: { ...DEFAULT_GITHUB_SCANNER_CONFIG, stateFetchIntervalMs: 1000 },
        onChanges,
      });
      await scanner.start();

      await vi.advanceTimersByTimeAsync(1000);

      expect(fetcher.fetchStates).toHaveBeenCalledTimes(1);
      expect(fetcher.fetchStates).toHaveBeenCalledWith([prRef, issueRef]);
      expect(fetcher.fetchPRState).not.toHaveBeenCalled();
      expect(fetcher.fetchIssueState).not.toHaveBeenCalled();
      expect(stateStore.getTaskState('task-1').prs).toHaveLength(1);
      expect(stateStore.getTaskState('task-1').issues).toHaveLength(1);
    });

    it('skips merged PRs while continuing to refresh non-terminal references', async () => {
      const fetcher = createMockFetcher(true);
      const mergedRef = makePRRef('task-1', 1);
      const closedRef = makePRRef('task-1', 2);
      const openRef = makePRRef('task-1', 3);
      const issueRef = makeIssueRef('task-1', 4);
      for (const ref of [mergedRef, closedRef, openRef, issueRef]) {
        stateStore.addReference(ref);
      }
      stateStore.updatePRState({ ...makePRState(mergedRef), status: 'merged' });
      stateStore.updatePRState({ ...makePRState(closedRef), status: 'closed' });
      stateStore.updatePRState(makePRState(openRef));
      fetcher.fetchStates = vi.fn().mockResolvedValue({ prs: [], issues: [] });

      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: { ...DEFAULT_GITHUB_SCANNER_CONFIG, stateFetchIntervalMs: 1000 },
        onChanges,
      });
      await scanner.start();

      await vi.advanceTimersByTimeAsync(1000);

      expect(fetcher.fetchStates).toHaveBeenCalledTimes(1);
      expect(fetcher.fetchStates).toHaveBeenCalledWith([closedRef, openRef, issueRef]);
    });

    it('stops polling refs once the owning task is completed, cancelled, or terminated, except a recent task\'s open PR', async () => {
      const fetcher = createMockFetcher(true);
      fetcher.fetchStates = vi.fn().mockResolvedValue({ prs: [], issues: [] });

      const completed = taskStore.createTask({ prompt: 'done', cwd: '/tmp' });
      taskStore.startTask(completed.id);
      taskStore.completeTask(completed.id);
      const cancelled = taskStore.createTask({ prompt: 'cancelled', cwd: '/tmp' });
      taskStore.startTask(cancelled.id);
      taskStore.cancelTask(cancelled.id);
      const terminated = taskStore.createTask({ prompt: 'terminated', cwd: '/tmp' });
      taskStore.startTask(terminated.id);
      taskStore.terminateTask(terminated.id);
      const active = taskStore.createTask({ prompt: 'still running', cwd: '/tmp' });

      const completedRef = makePRRef(completed.id, 1);
      const cancelledRef = makePRRef(cancelled.id, 2);
      const terminatedRef = makeIssueRef(terminated.id, 3);
      const activeRef = makePRRef(active.id, 4);
      for (const ref of [completedRef, cancelledRef, terminatedRef, activeRef]) {
        stateStore.addReference(ref);
      }
      stateStore.updatePRState(makePRState(completedRef));

      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: { ...DEFAULT_GITHUB_SCANNER_CONFIG, stateFetchIntervalMs: 1000 },
        onChanges,
      });
      await scanner.start();
      await vi.advanceTimersByTimeAsync(1000);

      expect(fetcher.fetchStates).toHaveBeenCalledTimes(1);
      // The just-finished task's PR was last seen open: it may have merged
      // since, so it is still polled (issue #3915). Refs of finished tasks
      // with no open PR state are not.
      expect(fetcher.fetchStates).toHaveBeenCalledWith([completedRef, activeRef]);
      expect(stateStore.getTaskState(completed.id).prs).toHaveLength(1);
      expect(stateStore.getPRState(completedRef)?.status).toBe('open');
    });

    it('backs off batched state fetches when GitHub returns a rate-limit diagnostic', async () => {
      const fetcher = createMockFetcher(true);
      const ref = makePRRef('task-1', 1);
      stateStore.addReference(ref);
      fetcher.fetchStates = vi.fn()
        .mockResolvedValueOnce({
          prs: [],
          issues: [],
          rateLimit: {
            kind: 'rate-limited',
            retryAfterMs: 5_000,
            message: 'RATE_LIMITED: API rate limit exceeded',
          },
        })
        .mockResolvedValueOnce({
          prs: [makePRState(ref)],
          issues: [],
        });

      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: { ...DEFAULT_GITHUB_SCANNER_CONFIG, stateFetchIntervalMs: 1000 },
        onChanges,
      });
      await scanner.start();

      const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await vi.advanceTimersByTimeAsync(1000);
      expect(fetcher.fetchStates).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(4000);
      expect(fetcher.fetchStates).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1000);
      expect(fetcher.fetchStates).toHaveBeenCalledTimes(2);
      expect(stateStore.getTaskState('task-1').prs).toHaveLength(1);

      consoleWarn.mockRestore();
    });

    it('fetches only newly detected refs immediately instead of refetching all known refs', async () => {
      const fetcher = createMockFetcher(true);
      fetcher.fetchStates = vi.fn().mockResolvedValue({ prs: [], issues: [] });
      const task = taskStore.createTask({ prompt: 'do stuff', cwd: '/tmp' });
      const existingRef = makePRRef(task.id, 1);
      stateStore.addReference(existingRef);
      (fetcher.inferOwnerRepo as ReturnType<typeof vi.fn>).mockResolvedValue({ owner: 'acme', repo: 'app' });

      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: DEFAULT_GITHUB_SCANNER_CONFIG,
        onChanges,
      });
      await scanner.start();

      const events: AgentEvent[] = [
        {
          type: 'tool_use',
          sessionId: 'sess-1',
          toolName: 'Bash',
          toolInput: { command: 'gh pr create --title "Fix"' },
          toolUseId: 'tool-99',
        },
        {
          type: 'tool_result',
          sessionId: 'sess-1',
          toolName: 'Bash',
          toolResponse: 'Created PR https://github.com/acme/app/pull/99',
          toolUseId: 'tool-99',
        },
      ];
      await scanner.processEventsImmediate('agent-1', events, task.id);
      await vi.advanceTimersByTimeAsync(0);

      expect(fetcher.fetchStates).toHaveBeenCalledTimes(1);
      expect(fetcher.fetchStates).toHaveBeenCalledWith([
        expect.objectContaining({ type: 'pr', owner: 'acme', repo: 'app', number: 99 }),
      ]);
    });

    it('concurrent fetch guard: second call returns immediately while first is in progress', async () => {
      const fetcher = createMockFetcher(true);
      const ref = makePRRef('task-1', 1);
      stateStore.addReference(ref);

      // fetchPRState returns a promise that we control manually
      let resolveFetch!: (v: GitHubPRState) => void;
      (fetcher.fetchPRState as ReturnType<typeof vi.fn>).mockImplementation(
        () => new Promise<GitHubPRState>((resolve) => { resolveFetch = resolve; }),
      );

      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: { ...DEFAULT_GITHUB_SCANNER_CONFIG, stateFetchIntervalMs: 1000 },
        onChanges,
      });
      await scanner.start();

      // First tick fires and starts a fetch (which hangs on our controlled promise)
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetcher.fetchPRState).toHaveBeenCalledTimes(1);

      // Second tick fires while the first is still in progress — should be skipped
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetcher.fetchPRState).toHaveBeenCalledTimes(1); // still 1, no duplicate

      // Resolve the first fetch to unblock
      resolveFetch(makePRState(ref));
      await vi.advanceTimersByTimeAsync(0); // flush microtasks

      // Third tick should proceed normally now
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetcher.fetchPRState).toHaveBeenCalledTimes(2);
    });

    it('per-ref error handling: one failing ref does not prevent fetching others', async () => {
      const fetcher = createMockFetcher(true);
      const ref1 = makePRRef('task-1', 1);
      const ref2 = makePRRef('task-1', 2);
      stateStore.addReference(ref1);
      stateStore.addReference(ref2);

      // First ref throws, second returns normally
      (fetcher.fetchPRState as ReturnType<typeof vi.fn>)
        .mockRejectedValueOnce(new Error('API rate limit'))
        .mockResolvedValueOnce(makePRState(ref2));

      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: { ...DEFAULT_GITHUB_SCANNER_CONFIG, stateFetchIntervalMs: 1000 },
        onChanges,
      });
      await scanner.start();

      // Suppress expected console.error
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

      await vi.advanceTimersByTimeAsync(1000);

      // Both refs should have been attempted
      expect(fetcher.fetchPRState).toHaveBeenCalledTimes(2);
      // The error was logged
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining('error fetching pr'),
        expect.any(Error),
      );

      consoleError.mockRestore();
    });

    it('generation guard: stop() mid-fetch causes remaining refs to be skipped', async () => {
      const fetcher = createMockFetcher(true);
      const ref1 = makePRRef('task-1', 1);
      const ref2 = makePRRef('task-1', 2);
      stateStore.addReference(ref1);
      stateStore.addReference(ref2);

      // First ref fetch calls stop() as a side effect, then resolves
      (fetcher.fetchPRState as ReturnType<typeof vi.fn>)
        .mockImplementationOnce(async () => {
          scanner!.stop();
          return makePRState(ref1);
        })
        .mockResolvedValueOnce(makePRState(ref2));

      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: { ...DEFAULT_GITHUB_SCANNER_CONFIG, stateFetchIntervalMs: 1000 },
        onChanges,
      });
      await scanner.start();

      await vi.advanceTimersByTimeAsync(1000);

      // First ref was fetched, but second should be skipped due to generation change
      expect(fetcher.fetchPRState).toHaveBeenCalledTimes(1);
      expect(scanner.isActive()).toBe(false);
    });
  });

  describe('repo-health tick', () => {
    it('skips invalid project ids and never calls the fetcher when no tracked repos are set', async () => {
      const repoHealthFetcher = vi.fn();
      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher: createMockFetcher(true),
        config: DEFAULT_GITHUB_SCANNER_CONFIG,
        onChanges,
        repoHealthFetcher,
      });
      await scanner.start();
      // setTrackedGithubRepos silently filters unsafe ids
      scanner.setTrackedGithubRepos(['github.com/owner/..', 'local/foo']);
      await vi.advanceTimersByTimeAsync(1);
      expect(repoHealthFetcher).not.toHaveBeenCalled();
      expect(scanner.getRepoHealthSnapshot().size).toBe(0);
    });

    it('drops cached entries for repos that left the tracked set', async () => {
      const initial = new Map([
        ['github.com/a/b', {
          openIssues: 1, openPullRequests: 2,
          pendingReviewPrs: [], repoUrl: 'https://github.com/a/b',
          lastFetchedAt: '2025-01-01T00:00:00Z',
        }],
      ]);
      const repoHealthFetcher = vi.fn().mockResolvedValueOnce(initial).mockResolvedValueOnce(new Map());
      const onRepoHealthChanged = vi.fn();
      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher: createMockFetcher(true),
        config: DEFAULT_GITHUB_SCANNER_CONFIG,
        onChanges,
        repoHealthFetcher,
        onRepoHealthChanged,
      });
      await scanner.start();

      scanner.setTrackedGithubRepos(['github.com/a/b']);
      await vi.runOnlyPendingTimersAsync();
      // Resolve the awaited first tick
      await Promise.resolve();
      await Promise.resolve();
      // Sanity: first tick populated the cache (via the immediate kick from start())
      // We don't strictly need to assert here, but it confirms the setup.

      // Now unpin the repo entirely
      scanner.setTrackedGithubRepos([]);
      // Next tick should observe empty tracked set and clear the cache
      await vi.advanceTimersByTimeAsync(600_000);
      await Promise.resolve();
      expect(scanner.getRepoHealthSnapshot().size).toBe(0);
    });

    it('returns the result map via getRepoHealthSnapshot after a successful batch', async () => {
      const fresh = new Map([
        ['github.com/cli/cli', {
          openIssues: 10, openPullRequests: 5,
          pendingReviewPrs: [],
          repoUrl: 'https://github.com/cli/cli',
          lastFetchedAt: '2025-01-01T00:00:00Z',
        }],
      ]);
      const repoHealthFetcher = vi.fn().mockResolvedValue(fresh);
      const onRepoHealthChanged = vi.fn();
      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher: createMockFetcher(true),
        config: DEFAULT_GITHUB_SCANNER_CONFIG,
        onChanges,
        repoHealthFetcher,
        onRepoHealthChanged,
      });
      await scanner.start();
      scanner.setTrackedGithubRepos(['github.com/cli/cli']);
      // The first kick was at start() with empty tracked set; trigger another tick now
      await vi.advanceTimersByTimeAsync(600_000);
      // Flush awaited microtasks from inside the tick
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      const snap = scanner.getRepoHealthSnapshot();
      expect(snap.get('github.com/cli/cli')?.openIssues).toBe(10);
      expect(onRepoHealthChanged).toHaveBeenCalled();
    });

    it('preserves cache on whole-batch failure (fetcher returns null)', async () => {
      const ok = new Map([
        ['github.com/cli/cli', {
          openIssues: 3, openPullRequests: 1,
          pendingReviewPrs: [],
          repoUrl: 'https://github.com/cli/cli',
          lastFetchedAt: '2025-01-01T00:00:00Z',
        }],
      ]);
      const repoHealthFetcher = vi.fn()
        .mockResolvedValueOnce(ok)
        .mockResolvedValueOnce(null); // second tick: whole-batch failure
      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher: createMockFetcher(true),
        config: DEFAULT_GITHUB_SCANNER_CONFIG,
        onChanges,
        repoHealthFetcher,
      });
      await scanner.start();
      scanner.setTrackedGithubRepos(['github.com/cli/cli']);
      await vi.advanceTimersByTimeAsync(600_000);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      // Second tick (null) must not blow away the cache
      await vi.advanceTimersByTimeAsync(600_000);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(scanner.getRepoHealthSnapshot().get('github.com/cli/cli')?.openIssues).toBe(3);
    });

    it('preserves cache and suppresses repo-health polling during rate-limit backoff', async () => {
      const ok = new Map([
        ['github.com/cli/cli', {
          openIssues: 3, openPullRequests: 1,
          pendingReviewPrs: [],
          repoUrl: 'https://github.com/cli/cli',
          lastFetchedAt: '2025-01-01T00:00:00Z',
        }],
      ]);
      const updated = new Map([
        ['github.com/cli/cli', {
          openIssues: 4, openPullRequests: 1,
          pendingReviewPrs: [],
          repoUrl: 'https://github.com/cli/cli',
          lastFetchedAt: '2025-01-01T00:10:00Z',
        }],
      ]);
      const repoHealthFetcher = vi.fn()
        .mockResolvedValueOnce(ok)
        .mockResolvedValueOnce({
          kind: 'rate-limited',
          retryAfterMs: 1_200_000,
          message: 'RATE_LIMITED: API rate limit exceeded',
        })
        .mockResolvedValueOnce(updated);
      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher: createMockFetcher(true),
        config: DEFAULT_GITHUB_SCANNER_CONFIG,
        onChanges,
        repoHealthFetcher,
      });
      await scanner.start();
      scanner.setTrackedGithubRepos(['github.com/cli/cli']);

      const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await vi.advanceTimersByTimeAsync(600_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(scanner.getRepoHealthSnapshot().get('github.com/cli/cli')?.openIssues).toBe(3);

      await vi.advanceTimersByTimeAsync(600_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(repoHealthFetcher).toHaveBeenCalledTimes(2);
      expect(scanner.getRepoHealthSnapshot().get('github.com/cli/cli')?.openIssues).toBe(3);

      await vi.advanceTimersByTimeAsync(600_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(repoHealthFetcher).toHaveBeenCalledTimes(3);
      expect(scanner.getRepoHealthSnapshot().get('github.com/cli/cli')?.openIssues).toBe(4);

      consoleWarn.mockRestore();
    });
  });

  describe('start() with pre-seeded reference triggers fetch and onChanges', () => {
    it('fetches PR state on timer tick and fires onChanges for first-fetch changes', async () => {
      const fetcher = createMockFetcher(true);
      const ref: GitHubReference = {
        type: 'pr', owner: 'acme', repo: 'app', number: 7,
        url: 'https://github.com/acme/app/pull/7',
        taskId: 'task-1', detectedAt: new Date(), detectedFrom: 'agent-1',
      };
      stateStore.addReference(ref);

      // Return a PR state with a failing check — diffPRState on first fetch
      // generates a ci_failed change
      const prState: GitHubPRState = {
        ref,
        title: 'Add feature',
        status: 'open',
        mergeable: 'MERGEABLE',
        author: 'bob',
        branch: 'feat',
        baseBranch: 'main',
        reviewDecision: null,
        reviewers: [],
        unresolvedThreads: [],
        totalComments: 0,
        checks: [
          { name: 'CI', status: 'completed', conclusion: 'failure' },
        ],
        lastFetchedAt: new Date(),
      };
      (fetcher.fetchPRState as ReturnType<typeof vi.fn>).mockResolvedValue(prState);

      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: { ...DEFAULT_GITHUB_SCANNER_CONFIG, stateFetchIntervalMs: 2000 },
        onChanges,
      });
      await scanner.start();

      // Advance timer to trigger fetchAllStates
      await vi.advanceTimersByTimeAsync(2000);

      // fetchPRState should have been called with the pre-seeded ref
      expect(fetcher.fetchPRState).toHaveBeenCalledWith(ref);

      // onChanges should fire with the ci_failed change from first-fetch diff
      expect(onChanges).toHaveBeenCalledTimes(1);
      expect(onChanges).toHaveBeenCalledWith(
        'task-1',
        expect.arrayContaining([
          expect.objectContaining({
            type: 'ci_failed',
            check: expect.objectContaining({ name: 'CI', conclusion: 'failure' }),
          }),
        ]),
      );
    });
  });

  describe('non-critical tick pause (issue #1785)', () => {
    it('skips the next state-fetch tick when the pause gate is elevated and resumes when cleared', async () => {
      const fetcher = createMockFetcher(true);
      stateStore.addReference({
        type: 'pr', owner: 'acme', repo: 'app', number: 1,
        url: 'https://github.com/acme/app/pull/1',
        taskId: 'task-1', detectedAt: new Date(), detectedFrom: 'agent-1',
      });
      let elevated = true;
      const recordPause = vi.fn();
      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: { ...DEFAULT_GITHUB_SCANNER_CONFIG, stateFetchIntervalMs: 1000 },
        onChanges,
        nonCriticalTickPause: {
          shouldSkipTick: () => elevated,
          recordPause,
        },
      });
      await scanner.start();

      (fetcher.fetchPRState as ReturnType<typeof vi.fn>).mockClear();
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetcher.fetchPRState).not.toHaveBeenCalled();
      expect(recordPause).toHaveBeenCalledWith('github-state-fetch');

      elevated = false;
      recordPause.mockClear();
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetcher.fetchPRState).toHaveBeenCalledTimes(1);
      expect(recordPause).not.toHaveBeenCalled();
    });

    it('skips the next repo-health tick when the pause gate is elevated', async () => {
      const fetcher = createMockFetcher(true);
      const repoHealthFetcher = vi.fn().mockResolvedValue(new Map());
      let elevated = true;
      const recordPause = vi.fn();
      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: DEFAULT_GITHUB_SCANNER_CONFIG,
        onChanges,
        repoHealthFetcher,
        nonCriticalTickPause: {
          shouldSkipTick: () => elevated,
          recordPause,
        },
      });
      await scanner.start();
      // start() kicks an immediate repo-health tick (also gated).
      expect(recordPause).toHaveBeenCalledWith('github-repo-health');
      expect(repoHealthFetcher).not.toHaveBeenCalled();

      recordPause.mockClear();
      // Push a tracked repo so a later tick would have work to do — the kick is
      // also gated while elevated.
      scanner.setTrackedGithubRepos(['github.com/acme/app']);
      expect(recordPause).toHaveBeenCalledWith('github-repo-health');
      expect(repoHealthFetcher).not.toHaveBeenCalled();
    });

    it('fails open when the pause gate is not wired (idle path unchanged)', async () => {
      const fetcher = createMockFetcher(true);
      stateStore.addReference({
        type: 'pr', owner: 'acme', repo: 'app', number: 1,
        url: 'https://github.com/acme/app/pull/1',
        taskId: 'task-1', detectedAt: new Date(), detectedFrom: 'agent-1',
      });
      scanner = new GitHubScannerService({
        taskStore, stateStore,
        fetcher,
        config: { ...DEFAULT_GITHUB_SCANNER_CONFIG, stateFetchIntervalMs: 1000 },
        onChanges,
      });
      await scanner.start();
      (fetcher.fetchPRState as ReturnType<typeof vi.fn>).mockClear();
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetcher.fetchPRState).toHaveBeenCalledTimes(1);
    });
  });
});
