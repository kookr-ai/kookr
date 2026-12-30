import React from 'react';
import { isStartingAgent } from '../store/finding-helpers.js';
import { StartingStatus } from './StartingStatus.js';
import type { AgentState } from '../../shared/protocol.js';
import type { CompletionDigest } from '../../shared/contracts/completion-digest.js';
import {
  commandPaletteHintKeys,
  detectShortcutPlatform,
  getDefaultShortcutBindings,
  type ShortcutBindingMap,
} from '../../shared/contracts/shortcut-bindings.js';
import { useNeedsYou, waitingOnLucyItems } from '../store/needs-you.js';
import { WaitingOnLucyRow } from './WaitingOnLucyRow.js';
import { useKookrStore } from '../store/useStore.js';
import { open as openOnboardingTour } from '../store/onboarding-store.js';
import { NARRATED_DEMO_YOUTUBE_URL } from './OnboardingTour.js';
import {
  PlaybookUsageTracker,
  resolveRecentPlaybookLabel,
  usageKeyPlaybookId,
  usageKeysOverlap,
} from '../store/playbook-usage.js';
import { compareCompletedAgents } from '../agent-buckets.js';
import { buildRuntimeMix, findingKindClass, findingTypeLabel, findingWaitStartedAt, finishedOutcomeLabel, formatAge, formatCost, formatCostRate, formatDuration, formatRelativeTimeAgo, prLinkLabel, projectLabel } from '../presentation.js';
import { relaunchFromAgent } from '../relaunch-from-agent.js';
import { isFireableSchedule, pickNextOverviewSchedule, scheduleNextRunLabel } from '../schedule-format.js';
import { track } from '../telemetry.js';
import { CliInstallGuidanceBanner } from './CliInstallGuidanceBanner.js';
import { SAMPLE_LAUNCH_PROMPTS } from './sample-launch-prompts.js';
import { ShortcutKeys } from './ShortcutKeys.js';
import { resolveHeadlineStatus, type HeadlineSignals } from '../design-system/truth-contract.js';

/** Distinct from Launch/Quick Launch's default banner id — the overview stays
 *  mounted under those overlays, so a shared id would collide (#3390). */
export const OVERVIEW_CLI_INSTALL_BANNER_ID = 'overview-cli-install-guidance-banner';

/** Rows shown in the "Waiting on you" list; the rest stay in the findings rail. */
const MAX_WAITING_ROWS = 6;

/** Rows shown in the "Running" list; the rest stay in the healthy rail. */
export const OVERVIEW_RUNNING_LIMIT = 6;

/** Recent playbooks shown on the overview; the tracker itself keeps up to five. */
export const OVERVIEW_RECENT_PLAYBOOK_LIMIT = 3;

/** Pinned playbooks shown on the overview; Launch still lists the full pin set. */
export const OVERVIEW_PINNED_PLAYBOOK_LIMIT = 3;

/**
 * Stable playbook id to preselect in Launch from an overview chip.
 *
 * Chips store usage keys (`sourceCwd::id`, or a legacy bare id), not the
 * display label — a rename must not select a different catalog entry that
 * happens to share the old name. Always pass the id so Launch can resolve
 * after its catalog fetch; PlaybookBrowser already stays on the list (and
 * does not submit) when that id is absent.
 */
function resolveOverviewChipPlaybookId(usageKey: string): string | undefined {
  const id = usageKeyPlaybookId(usageKey);
  return id.length > 0 ? id : undefined;
}

/** Recently finished tasks shown on the overview; the rail keeps the rest. */
export const OVERVIEW_RECENT_COMPLETED_LIMIT = 3;

/** Published install + first-agent walkthrough (docs-only; no in-app copy). */
export const GETTING_STARTED_GUIDE_URL =
  'https://github.com/kookr-ai/kookr/blob/main/docs/getting-started.md';

/**
 * Compact, neutral evidence markers for one Recently finished row, read from
 * the agent's `completionDigest`. Deliberately presence-based, not outcome-based:
 * these prove a task *recorded* test/verification output or opened a PR — they
 * never assert the tests passed, the criteria were met, or the PR merged. Full
 * detail (test summary text, how-to-verify commands, criteria verdict) stays in
 * the selected-task pane; this is only the "there's evidence to review" signal
 * an operator needs to decide what to open next.
 *
 * At most two evidence *types* render (issue #2851):
 *  1. a neutral tests/verification tag, and
 *  2. an actionable PR link (or links, when a task opened several).
 * A row whose digest carries none of these renders nothing extra, and a
 * cancelled/terminated task gains no success wording from these markers.
 */
function CompletedRowEvidence({
  digest,
  taskName,
}: {
  digest: CompletionDigest | undefined;
  taskName: string;
}) {
  if (!digest) return null;

  const hasTestSummary =
    typeof digest.testSummary === 'string' && digest.testSummary.trim() !== '';
  const hasVerificationCommands =
    Array.isArray(digest.verificationCommands) && digest.verificationCommands.length > 0;
  // Ignore blank/whitespace URLs so an empty string never renders a dead link.
  // Guard the element type too: a malformed digest with a non-string entry must
  // not throw and take down the whole overview render (this surface is at least
  // as defensive as the sibling detail-pane PR list).
  const prUrls = (digest.prUrls ?? []).filter(
    (url): url is string => typeof url === 'string' && url.trim() !== '',
  );

  const showTestsTag = hasTestSummary || hasVerificationCommands;
  const showPrLinks = prUrls.length > 0;
  if (!showTestsTag && !showPrLinks) return null;

  // Neutral by design: a test *summary* (even one describing failures) shows
  // "Tests", command-only evidence shows "Verification evidence" — never
  // "Verified"/"Passed", which would claim an outcome the digest can't prove.
  const testsLabel = hasTestSummary ? 'Tests' : 'Verification evidence';
  // Hover context without any success claim; the tag text itself stays neutral.
  const testsTitle = hasTestSummary
    ? digest.testSummary
    : 'Verification commands recorded';

  return (
    <span className="overview-completed-evidence" data-testid="overview-completed-evidence">
      {showTestsTag && (
        <span
          className="overview-completed-evidence-tag"
          data-testid="overview-completed-evidence-tests"
          title={testsTitle}
        >
          {testsLabel}
        </span>
      )}
      {showPrLinks && (
        <span
          className="overview-completed-evidence-prs"
          data-testid="overview-completed-evidence-prs"
        >
          {/* Every PR renders as its own link so multiple PRs stay discoverable
              rather than silently collapsing to the first URL. */}
          {prUrls.map((url, i) => (
            <a
              key={`${url}-${i}`}
              className="overview-completed-pr-link"
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`Open ${prLinkLabel(url)} for ${taskName} (opens in new tab)`}
            >
              {prLinkLabel(url)}
              <span aria-hidden="true"> ↗</span>
            </a>
          ))}
        </span>
      )}
    </span>
  );
}

interface Props {
  /**
   * Agents currently needing input — App's rail `findings` bucket
   * (buildAgentBuckets), already classified and priority-ordered. Passed
   * through rather than recomputed so the overview always matches the rail.
   */
  waiting: AgentState[];
  /**
   * Healthy running agents — App's rail `healthy` bucket
   * (buildAgentBuckets / isHealthyRunning). Passed through so the
   * overview count and the short running list share one source.
   */
  running: AgentState[];
  /**
   * Agents in a terminal task state — App's rail `completed` bucket
   * (buildAgentBuckets), already newest-first. Passed through so the
   * overview count and the short recent list share one source.
   */
  completed: AgentState[];
  onLaunch: () => void;
  /**
   * Opens Launch on the Manual tab with this starter prompt filled.
   * First-run chips only — cwd and Launch stay operator-controlled; nothing
   * is submitted (issue #3397). Optional so isolated overview tests keep
   * today's no-op click when App is not wired.
   */
  onLaunchSample?: (prompt: string) => void;
  /**
   * Opens Launch on the Playbooks tab (pinned and recent chips).
   * Called with the chip's stable playbook id. Launch preselects when that
   * catalog entry exists; a missing entry still opens the Playbooks tab and
   * does not submit.
   */
  onLaunchPlaybooks?: (playbookId?: string) => void;
  /** Opens the existing Schedules dialog (first-run CTA or next-scheduled row). */
  onOpenSchedules?: () => void;
  /**
   * Opens the Diagnostics / Operations panel (same surface as the command
   * palette). First-run empty state only — returning "All clear" hides it.
   */
  onCheckSetup?: () => void;
  /**
   * Open Cost Comparison when the live-spend chip is clicked (issue #3391).
   * Optional so isolated overview tests keep today's non-interactive span.
   */
  onOpenCostComparison?: () => void;
  /**
   * Expand and scroll the Completed rail when the "+N more in Finished"
   * overflow is clicked (issue #3392). Same opener as the status-bar 24h
   * completed chip. Optional so isolated overview tests keep today's
   * non-interactive overflow line.
   */
  onExpandCompleted?: () => void;
  /**
   * Expand and scroll the Healthy rail when the "+N more in Working"
   * overflow is clicked (issue #3406). Sibling of {@link onExpandCompleted}:
   * bumps an App-owned nonce so the app expands Healthy if it was collapsed
   * and scrolls that section into view. Optional so isolated overview tests
   * keep today's non-interactive overflow line.
   */
  onExpandHealthy?: () => void;
  shortcutBindings?: ShortcutBindingMap;
  /** Optional health-signal overrides for tests or parent-supplied probes (for example Relay health). */
  headlineSignals?: Partial<HeadlineSignals>;
}

/**
 * Overview rendered in the detail area when no task is selected (issue F8).
 * Previously the detail panel was hidden entirely, leaving the right ~70% of
 * the viewport blank until the user clicked a task in the rail.
 */
export function OverviewEmptyState({
  waiting,
  running,
  completed,
  onLaunch,
  onLaunchSample,
  onLaunchPlaybooks,
  onOpenSchedules,
  onCheckSetup,
  onOpenCostComparison,
  onExpandCompleted,
  onExpandHealthy,
  shortcutBindings = getDefaultShortcutBindings(detectShortcutPlatform()),
  headlineSignals,
}: Props) {
  const selectAgent = useKookrStore((s) => s.selectAgent);
  const setRelaunchTask = useKookrStore((s) => s.setRelaunchTask);
  const sttUrl = useKookrStore((s) => s.sttUrl);
  const playbooks = useKookrStore((s) => s.playbooks);
  const schedules = useKookrStore((s) => s.schedules);
  const availableAgentTypes = useKookrStore((s) => s.availableAgentTypes);
  const connected = useKookrStore((s) => s.connected);
  const serverStartedAt = useKookrStore((s) => s.serverStartedAt);
  const resourceStatusReceivedAtMs = useKookrStore((s) => s.resourceStatusReceivedAtMs);
  const fleetVitalsReceivedAtMs = useKookrStore((s) => s.fleetVitalsReceivedAtMs);
  const cpuPercent = useKookrStore(
    (s) => s.resourceStatus?.host.cpuUsagePercent ?? s.fleetVitals?.machine.cpuUsagePercent ?? null,
  );
  const openCircuitBreakers = useKookrStore(
    (s) => s.circuitBreakers.filter((b) => b.state === 'open').length,
  );
  const criticalBlocks = useKookrStore(
    (s) => s.diagnosticReport?.findings.filter((f) => f.severity === 'critical').length ?? 0,
  );
  const bypassAllPermissions = useKookrStore((s) => s.bypassAllPermissions);
  const selectedProject = useKookrStore((s) => s.selectedProject);
  const agents = useKookrStore((s) => s.agents);
  const nextSchedule = pickNextOverviewSchedule(schedules);
  const nextRun = nextSchedule ? scheduleNextRunLabel(nextSchedule) : null;
  const nextScheduleFireable = nextSchedule ? isFireableSchedule(nextSchedule) : false;
  // pickNextOverviewSchedule falls back to a paused or exhausted stand-in when
  // nothing will fire; name that state truthfully instead of "Next scheduled".
  const nextScheduleHeading = !nextSchedule
    ? null
    : nextScheduleFireable
      ? 'Next scheduled'
      : !nextSchedule.enabled && nextSchedule.stopReason !== 'trigger_limit_reached'
        ? 'Schedules paused'
        : 'Schedules inactive';
  const nextScheduleAriaLabel = nextSchedule && nextRun && nextScheduleHeading
    ? (nextScheduleFireable
        ? `Open schedules: ${nextSchedule.name}, ${nextRun}`
        : `${nextScheduleHeading} — open schedules: ${nextSchedule.name}, ${nextRun}`)
    : undefined;
  const runningCount = running.length;
  const completedCount = completed.length;
  // Questions and permission prompts wait on the operator as much as findings do, so they count here too.
  const needsYou = useNeedsYou(waiting, { selectedProject, agents });
  const waitingOnLucy = waitingOnLucyItems(needsYou);
  const waitingTotal = waitingOnLucy.length + waiting.length;
  const hasAnyTask = waitingTotal > 0 || runningCount > 0 || completedCount > 0;
  // Uninitialized unit-test stores leave `connected: false` with no snapshot or
  // vitals timestamp; real connected sessions populate at least one of these,
  // so disconnects after any live session still trip the truth contract.
  const hasLiveConnectionState =
    connected
    || serverStartedAt !== null
    || resourceStatusReceivedAtMs !== null
    || fleetVitalsReceivedAtMs !== null;
  const headlineStatus = resolveHeadlineStatus({
    connected: headlineSignals?.connected ?? (hasLiveConnectionState ? connected : undefined),
    cpuPercent: headlineSignals?.cpuPercent ?? cpuPercent,
    relayHealthy: headlineSignals?.relayHealthy,
    noisyDetectorRate: headlineSignals?.noisyDetectorRate,
    openCircuitBreakers: headlineSignals?.openCircuitBreakers ?? openCircuitBreakers,
    criticalBlocks: headlineSignals?.criticalBlocks ?? criticalBlocks,
    actionNeededCount: waitingTotal,
    bypassAllPermissions: headlineSignals?.bypassAllPermissions ?? bypassAllPermissions,
    hasAnyTask,
    activeCount: runningCount,
  });
  // First-run only: once any task exists the operator already launched, so the
  // install nudge would be noise. Empty `availableAgentTypes` before the first
  // WS snapshot is the same flash Launch/Quick Launch already accept (#3390).
  const noAgentCliDetected = !hasAnyTask && availableAgentTypes.length === 0;
  // Composition across every live bucket, not just what needs input — answers
  // "what am I running?" at a glance (issue #2670).
  const liveAgents = [...waiting, ...running, ...completed];
  const runtimeMix = buildRuntimeMix(liveAgents);
  // Aggregate spend across the same live buckets — answers "what is it costing
  // me right now?" (issue #3136). Zero-safe: agents with missing/zero
  // tokenUsage contribute nothing, and the chip is hidden when the total is 0
  // (mirrors DetailPanel's `costUsd > 0` idiom for agents lacking pricing).
  const fleetCostUsd = liveAgents.reduce(
    (sum, agent) => sum + (agent.tokenUsage?.costUsd ?? 0),
    0,
  );
  const showFleetCost = fleetCostUsd > 0;
  // Agents on a subscription report a cost of 0 and some report none at all, so
  // the sum alone would read as the cost of everything listed.
  const noCostCount = liveAgents.filter((agent) => !((agent.tokenUsage?.costUsd ?? 0) > 0)).length;
  const fleetCostText = `${formatCost(fleetCostUsd)} metered${noCostCount > 0 ? ` · ${noCostCount} with no cost reported` : ''}`;
  const showCreateScheduleCta = !hasAnyTask && schedules.length === 0;
  const recentCompleted = [...completed]
    .sort(compareCompletedAgents)
    .slice(0, OVERVIEW_RECENT_COMPLETED_LIMIT);
  // Read localStorage on every render. Same-tab recordLaunch / togglePin
  // do not fire `storage`, and the overview stays mounted after a playbook
  // launch from this screen (new tasks do not auto-select), so a
  // playbooks-only memo would keep the pre-launch order.
  const usage = new PlaybookUsageTracker();
  const pinnedKeys = [...usage.getPinned()];
  const pinnedPlaybooks = pinnedKeys
    .slice(0, OVERVIEW_PINNED_PLAYBOOK_LIMIT)
    .map((key) => ({
      key,
      label: resolveRecentPlaybookLabel(key, playbooks),
    }));
  const recentPlaybooks = usage.getRecent()
    .filter((key) => !pinnedKeys.some((pinned) => usageKeysOverlap(key, pinned)))
    .slice(0, OVERVIEW_RECENT_PLAYBOOK_LIMIT)
    .map((key) => ({
      key,
      label: resolveRecentPlaybookLabel(key, playbooks),
    }));
  const handlePlaybookChipClick = (usageKey: string) => {
    onLaunchPlaybooks?.(resolveOverviewChipPlaybookId(usageKey));
  };

  return (
    <div className="overview-empty" data-testid="overview-empty-state">
      <div className="overview-empty-inner">
        <div className="overview-counts">
          <div className="overview-count">
            <span className="overview-count-value">{runningCount}</span>
            <span className="overview-count-label">running</span>
          </div>
          <div className={`overview-count${waitingTotal > 0 ? ' overview-count-attention' : ''}`}>
            <span className="overview-count-value">{waitingTotal}</span>
            <span className="overview-count-label">needs input</span>
          </div>
          <div className="overview-count">
            <span className="overview-count-value">{completedCount}</span>
            <span className="overview-count-label">finished</span>
          </div>
        </div>

        {(runtimeMix.length > 0 || showFleetCost) && (
          <p className="overview-runtime-mix" data-testid="overview-runtime-mix">
            {runtimeMix.map((entry, index) => (
              <React.Fragment key={entry.agentType}>
                {index > 0 && <span className="overview-runtime-mix-sep"> · </span>}
                <span className="overview-runtime-mix-entry">
                  {entry.label} {entry.count}
                </span>
              </React.Fragment>
            ))}
            {showFleetCost && (
              <>
                {runtimeMix.length > 0 && (
                  <span className="overview-runtime-mix-sep"> · </span>
                )}
                {onOpenCostComparison ? (
                  <button
                    type="button"
                    className="overview-runtime-mix-entry"
                    data-testid="overview-fleet-cost"
                    title="Cost reported by running, waiting and finished agents. Agents on a subscription report none."
                    aria-label={`${fleetCostText}. Open Cost Comparison`}
                    onClick={onOpenCostComparison}
                  >
                    {fleetCostText}
                  </button>
                ) : (
                  <span
                    className="overview-runtime-mix-entry"
                    data-testid="overview-fleet-cost"
                    title="Cost reported by running, waiting and finished agents. Agents on a subscription report none."
                  >
                    {fleetCostText}
                  </span>
                )}
              </>
            )}
          </p>
        )}

        {waitingTotal > 0 ? (
          <div className="overview-waiting">
            <h3 className="overview-waiting-title">Waiting on you</h3>
            <ul className="overview-waiting-list">
              {waitingOnLucy.slice(0, MAX_WAITING_ROWS).map((item) => (
                <li key={item.id}>
                  <WaitingOnLucyRow item={item} variant="overview" />
                </li>
              ))}
              {waiting.slice(0, Math.max(0, MAX_WAITING_ROWS - waitingOnLucy.length)).map((agent) => {
                const age = formatAge(findingWaitStartedAt(agent));
                const isTurnComplete = agent.anomaly
                  ? findingKindClass(agent.anomaly.type, agent.turnState) === 'turn-complete'
                  : false;
                return (
                  <li key={agent.agentId}>
                    <button
                      type="button"
                      className="overview-waiting-row"
                      onClick={() => selectAgent(agent.agentId)}
                    >
                      <span className={`overview-waiting-kind${isTurnComplete ? ' overview-waiting-kind--done' : ''}`}>
                        {findingTypeLabel(agent)}
                      </span>
                      <span className="overview-waiting-name">{agent.taskName ?? agent.agentId}</span>
                      <span className="overview-waiting-meta">
                        {agent.projectDisplayLabel ?? projectLabel(agent.cwd)}
                        {age && <> · waiting {age}</>}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            {waitingTotal > MAX_WAITING_ROWS && (
              <p className="overview-waiting-more">
                +{waitingTotal - MAX_WAITING_ROWS} more in the findings rail
              </p>
            )}
          </div>
        ) : (
          <p
            className={
              headlineStatus.isAllClear
                ? 'findings-all-clear'
                : `overview-headline-status overview-headline-status--${headlineStatus.tier}`
            }
            data-testid="overview-headline-status"
            data-truth-tier={headlineStatus.tier}
          >
            {headlineStatus.headline}
          </p>
        )}

        {runningCount > 0 && (
          <div className="overview-running" data-testid="overview-running">
            <h3 className="overview-waiting-title">Running</h3>
            <ul className="overview-waiting-list">
              {running.slice(0, OVERVIEW_RUNNING_LIMIT).map((agent) => {
                const duration = formatDuration(agent.startedAt);
                // Per-row burn rate (same helper as finding cards), not the
                // fleet-total spend chip above.
                const costRate = formatCostRate(agent.tokenUsage?.costUsd, agent.startedAt);
                return (
                  <li key={agent.agentId}>
                    <button
                      type="button"
                      className="overview-waiting-row"
                      onClick={() => selectAgent(agent.agentId, agent.taskId)}
                    >
                      <span className="overview-waiting-name">{agent.taskName ?? agent.agentId}</span>
                      <span className="overview-waiting-meta">
                        {agent.projectDisplayLabel ?? projectLabel(agent.cwd)}
                        {isStartingAgent(agent)
                          ? <> · <StartingStatus agent={agent} /></>
                          : duration && <> · running {duration}</>}
                        {costRate && (
                          <> · <span data-testid="overview-running-cost-rate">{costRate}</span></>
                        )}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            {runningCount > OVERVIEW_RUNNING_LIMIT && (
              onExpandHealthy ? (
                <button
                  type="button"
                  className="overview-waiting-more"
                  data-testid="overview-running-overflow"
                  aria-label={`+${runningCount - OVERVIEW_RUNNING_LIMIT} more in Working. Show working tasks`}
                  onClick={onExpandHealthy}
                >
                  +{runningCount - OVERVIEW_RUNNING_LIMIT} more in Working
                </button>
              ) : (
                <p className="overview-waiting-more">
                  +{runningCount - OVERVIEW_RUNNING_LIMIT} more in Working
                </p>
              )
            )}
          </div>
        )}

        {recentCompleted.length > 0 && (
          <div className="overview-completed" data-testid="overview-recent-completed">
            <h3 className="overview-waiting-title">Recently finished</h3>
            <ul className="overview-completed-list">
              {recentCompleted.map((agent) => {
                const name = agent.taskName ?? agent.agentId;
                const finishedAgo = formatRelativeTimeAgo(agent.finishedAt);
                const costUsd = agent.tokenUsage?.costUsd;
                const cost = costUsd !== undefined && costUsd > 0 ? formatCost(costUsd) : undefined;
                const canRelaunch = Boolean(agent.taskId);
                return (
                  <li key={agent.agentId} className="overview-completed-row">
                    <span className="overview-completed-name">{name}</span>
                    {agent.taskStatus !== undefined && agent.taskStatus !== 'completed' && (
                      <span
                        className={`overview-completed-outcome${agent.launchFailure ? ' failed' : ''}`}
                        data-testid="overview-completed-outcome"
                        title={agent.launchFailure}
                      >
                        {finishedOutcomeLabel(agent)}
                      </span>
                    )}
                    {(finishedAgo || cost) && (
                      <span className="overview-completed-meta">
                        {finishedAgo}
                        {finishedAgo && cost && ' · '}
                        {cost && <span data-testid="overview-completed-cost">{cost}</span>}
                      </span>
                    )}
                    <CompletedRowEvidence digest={agent.completionDigest} taskName={name} />
                    <span className="overview-completed-actions">
                      <button
                        type="button"
                        className="btn-xs"
                        data-testid="overview-completed-open"
                        aria-label={`Open ${name}`}
                        onClick={() => selectAgent(agent.agentId, agent.taskId)}
                      >
                        Open
                      </button>
                      {canRelaunch && (
                        <button
                          type="button"
                          className="btn-xs"
                          data-testid="overview-completed-relaunch"
                          aria-label={`Relaunch ${name}`}
                          onClick={() => {
                            track({ type: 'task_relaunched', agentId: agent.agentId });
                            void relaunchFromAgent(agent, setRelaunchTask);
                          }}
                        >
                          Relaunch
                        </button>
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
            {completed.length > OVERVIEW_RECENT_COMPLETED_LIMIT && (
              onExpandCompleted ? (
                <button
                  type="button"
                  className="overview-waiting-more"
                  data-testid="overview-completed-overflow"
                  aria-label={`+${completed.length - OVERVIEW_RECENT_COMPLETED_LIMIT} more in Finished. Show finished tasks`}
                  onClick={onExpandCompleted}
                >
                  +{completed.length - OVERVIEW_RECENT_COMPLETED_LIMIT} more in Finished
                </button>
              ) : (
                <p className="overview-waiting-more">
                  +{completed.length - OVERVIEW_RECENT_COMPLETED_LIMIT} more in Finished
                </p>
              )
            )}
          </div>
        )}

        {noAgentCliDetected && <CliInstallGuidanceBanner id={OVERVIEW_CLI_INSTALL_BANNER_ID} />}

        <div className="overview-launch-actions">
          <button
            type="button"
            className="btn-primary"
            onClick={onLaunch}
            aria-describedby={noAgentCliDetected ? OVERVIEW_CLI_INSTALL_BANNER_ID : undefined}
          >
            Launch New Task
          </button>
          {showCreateScheduleCta && (
            <button
              type="button"
              className="btn-secondary"
              data-testid="overview-create-schedule"
              onClick={() => onOpenSchedules?.()}
            >
              Create a schedule
            </button>
          )}
        </div>

        {!hasAnyTask && (
          <div className="overview-sample-prompts" data-testid="overview-sample-prompts">
            {/* Sibling of "New to Kookr?" — nesting under that label would
                concatenate accessible names. Each chip is its own button. */}
            <div className="sample-prompt-chips" role="group" aria-label="Starter prompts">
              {SAMPLE_LAUNCH_PROMPTS.map((sample) => (
                <button
                  key={sample.id}
                  type="button"
                  className="sample-prompt-chip"
                  data-testid="overview-sample-prompt"
                  title={sample.prompt}
                  onClick={() => onLaunchSample?.(sample.prompt)}
                >
                  {sample.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {pinnedPlaybooks.length > 0 && (
          <div className="overview-recent-playbooks" data-testid="overview-pinned-playbooks">
            <h3 className="overview-waiting-title">Pinned playbooks</h3>
            <div className="overview-recent-playbooks-list">
              {pinnedPlaybooks.map((playbook) => (
                <button
                  type="button"
                  key={playbook.key}
                  className="btn-secondary overview-recent-playbook"
                  data-testid="overview-pinned-playbook"
                  data-playbook-key={playbook.key}
                  onClick={() => handlePlaybookChipClick(playbook.key)}
                >
                  {playbook.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {recentPlaybooks.length > 0 && (
          <div className="overview-recent-playbooks" data-testid="overview-recent-playbooks">
            <h3 className="overview-waiting-title">Recent playbooks</h3>
            <div className="overview-recent-playbooks-list">
              {recentPlaybooks.map((playbook) => (
                <button
                  type="button"
                  key={playbook.key}
                  className="btn-secondary overview-recent-playbook"
                  data-testid="overview-recent-playbook"
                  data-playbook-key={playbook.key}
                  onClick={() => handlePlaybookChipClick(playbook.key)}
                >
                  {playbook.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {nextSchedule && nextRun && nextScheduleHeading && (
          <div className="overview-next-schedule" data-testid="overview-next-schedule">
            <h3 className="overview-waiting-title">{nextScheduleHeading}</h3>
            <button
              type="button"
              className="overview-waiting-row"
              data-testid="overview-next-schedule-row"
              aria-label={nextScheduleAriaLabel}
              onClick={() => onOpenSchedules?.()}
            >
              <span className="overview-waiting-name">{nextSchedule.name}</span>
              <span className="overview-waiting-meta">{nextRun}</span>
            </button>
          </div>
        )}

        {!hasAnyTask && (
          <p className="overview-tour-reentry">
            New to Kookr?{' '}
            <button
              type="button"
              className="overview-tour-link"
              onClick={() => openOnboardingTour()}
            >
              Take the tour
            </button>
            {' · '}
            <a
              className="overview-tour-link"
              href={NARRATED_DEMO_YOUTUBE_URL}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="overview-demo-link"
            >
              Watch the 2-minute demo
            </a>
            {' · '}
            <a
              className="overview-tour-link"
              href={GETTING_STARTED_GUIDE_URL}
              target="_blank"
              rel="noopener noreferrer"
            >
              Getting Started
            </a>
            {' · '}
            <button
              type="button"
              className="overview-tour-link"
              onClick={() => onCheckSetup?.()}
            >
              Check setup
            </button>
            <span className="overview-setup-fallback">
              {' '}
              (<code>pnpm run doctor</code>)
            </span>
          </p>
        )}

        <p className="detail-empty-hint">
          {/* Palette chord is fixed in App.tsx keydown — not in SHORTCUT_ACTIONS. */}
          <ShortcutKeys keys={commandPaletteHintKeys(detectShortcutPlatform())} /> palette
          {' · '}
          <ShortcutKeys binding={shortcutBindings.quick_launch} /> quick launch
          {sttUrl !== '' && (
            <> · <ShortcutKeys binding={shortcutBindings.stt_toggle} /> voice</>
          )}
          {hasAnyTask && (
            <> · <ShortcutKeys binding={shortcutBindings.next_task} />/<ShortcutKeys binding={shortcutBindings.previous_task} /> cycle tasks</>
          )}
          {waiting.length > 0 && (
            <> · <ShortcutKeys binding={shortcutBindings.next_bottleneck} /> next finding</>
          )}
        </p>
      </div>
    </div>
  );
}
