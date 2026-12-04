export interface TaskSummary {
  taskId: string;
  name?: string;
  status: string;
  startedAt?: string;
}

export interface PendingReviewPr {
  number: number;
  title: string;
  url: string;
}

export interface ProjectRepoHealth {
  openIssues: number;
  openPullRequests: number;
  pendingReviewPrs: PendingReviewPr[];
  repoUrl: string;
  lastFetchedAt: string;
}

export interface ProjectGithubLink {
  kind: 'issue' | 'pr';
  number: number;
  taskId: string;
  taskName?: string;
}

export interface ProjectSummary {
  project: string;
  displayName: string;
  color: number;
  activeAgents: number;
  stalledAgents?: number;
  findingCount: number;
  todayPrCount: number;
  weekPrCount: number;
  dailyLimit?: number;
  budgetWarnUsd?: number;
  /** Project-specific zero-drain issue allowance; -1 means unlimited. */
  zeroDrainIssueLimit?: number;
  /** Resolved allowance after applying the project override and deployment default. */
  effectiveZeroDrainIssueLimit?: number;
  /** Deployment-provided ceiling; omitted when the installation is unrestricted. */
  zeroDrainIssueLimitMax?: number;
  /**
   * Accumulated agent spend for this project in USD, summed from each of the
   * project's agents' `tokenUsage.costUsd`. Surfaced next to `budgetWarnUsd` for
   * at-a-glance context. Note `budgetWarnUsd` is a *per-task* threshold, so this
   * project-wide total is a reference figure, not the value the per-task budget
   * alert compares against. Omitted when the project has no agents with a
   * recorded cost.
   */
  costUsd?: number;
  /**
   * True when `costUsd` is surfaced but at least one agent has token usage with
   * no recorded cost (un-priced model / cost not yet computed), so the total
   * under-states spend. Omitted when every agent with usage is priced.
   */
  costPartial?: boolean;
  /**
   * Contribution attempts currently in Kookr's `pr_open` state. This is scoped
   * to Kookr agent attempts; repo-wide open PRs live at `repoHealth.openPullRequests`.
   */
  openContributionAttempts: number;
  lastContribution?: string;
  recentTasks: TaskSummary[];
  notes?: string;
  tracked: boolean;
  prLessonsProcessed?: number;
  prLessonsDistillations?: number;
  prLessonsRawLines?: number;
  localPath?: string;
  /**
   * Per-project automation pause. Default true when omitted (allowed).
   * Explicit false = autonomous launches for this project are halted.
   */
  automationEnabled?: boolean;
  /** ISO timestamp the current project-automation pause began; omitted while allowed. */
  automationPausedSince?: string;
  repoHealth?: ProjectRepoHealth;
  openIssuesTiedToActiveTasks?: number;
  openPrsTiedToActiveTasks?: number;
  activeTaskGithubLinks?: ProjectGithubLink[];
}
