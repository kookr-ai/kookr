import React, { useState, useRef, useEffect, useMemo } from 'react';
import {
  buildAgentSelectionOptions,
  shouldDisableLaunchForGrokAuth,
  shouldShowGrokAuthBanner,
  type Playbook,
  type ClientMessage,
  type AgentSelection,
  type GrokAuthStatusResponse,
} from '../../shared/protocol.js';
import type {
  CheckoutMissingPlaybooks,
  LaunchDependency,
  PlaybookParameterOption,
  PlaybookScope,
  PlaybookSourceIdentity,
} from '../../shared/contracts/playbook.js';
import { isSamePlaybookResource } from '../playbook-source-identity.js';
import type { ProjectSummary } from '../../shared/protocol.js';
import { useKookrStore } from '../store/useStore.js';
import { useShallow } from 'zustand/react/shallow';

import { projectLabel, projectColor } from '../presentation.js';
import { PlaybookUsageTracker, matchesUsageKey, snapshotKey } from '../store/playbook-usage.js';
import {
  matchPlaybookSearch,
  PLAYBOOK_MATCH_CARD,
  playbookSearchWords,
  type PlaybookMatchTier,
} from '../playbook-search.js';
import { mergeParamDefaults } from '../store/playbook-params.js';
import { resolveParameterSource, mergeSourceAndStaticOptions } from '../store/playbook-source-resolver.js';
import { RecentPaths } from '../store/recent-paths.js';
import { AgentTypeSelector } from './AgentTypeSelector.js';
import { LaunchEffortModelPickers } from './LaunchEffortModelPickers.js';
import { optionalLaunchPins, restoreLastLaunchPins, sanitizeLaunchPins } from './launch-effort-model.js';
import { saveLastLaunchPins } from '../store/last-launch-pins.js';
import { GROK_AUTH_BANNER_ID, GrokAuthPreflightBanner } from './GrokAuthPreflightBanner.js';
import { LAUNCH_QUOTA_BANNER_ID, LaunchQuotaBanner } from './LaunchQuotaBanner.js';
import { useLaunchQuotaWarning } from '../hooks/useLaunchQuotaWarning.js';
import { launchLoopedPlaybook, replaceRalphLoopWithNew } from '../api/index.js';
import { FilterableSelect } from './FilterableSelect.js';
import { ConfirmDialog } from './ConfirmDialog.js';

const usageTracker = new PlaybookUsageTracker();
const recentPaths = new RecentPaths();
const HOST_COLLAPSIBLE_DEPENDENCIES = new Set<LaunchDependency>(['kb']);

/** Shape of the 409 body when the launch hits an active loop with the same key. */
interface DuplicateRalphLoopConflict {
  kind: 'duplicate_active_loop';
  taskId: string;
  currentIteration: number;
  /** Epoch ms; 0 means the loop never started its first iteration. */
  lastIterationStartedAt: number;
  loopStatus: 'running' | 'paused';
}

/** Shape of the 409 body when the standalone Ralph plugin would double-fire. */
interface StandaloneRalphPluginConflict {
  kind: 'standalone_ralph_plugin';
  matchedFiles: string[];
  reasons: string[];
}

type RalphLoopConflict = DuplicateRalphLoopConflict | StandaloneRalphPluginConflict;

/** Extract a typed conflict from a 409 response body. Returns null if the
 *  shape isn't recognized so old backends fall through to the generic toast. */
function parseRalphLoopConflict(body: unknown): RalphLoopConflict | null {
  if (typeof body !== 'object' || body === null) return null;
  const obj = body as Record<string, unknown>;
  if (obj.conflictKind === 'standalone_ralph_plugin') {
    const matchedFiles = Array.isArray(obj.matchedFiles)
      ? obj.matchedFiles.filter((value): value is string => typeof value === 'string')
      : [];
    const reasons = Array.isArray(obj.reasons)
      ? obj.reasons.filter((value): value is string => typeof value === 'string')
      : [];
    return { kind: 'standalone_ralph_plugin', matchedFiles, reasons };
  }
  if (obj.conflictKind !== 'duplicate_active_loop') return null;
  if (typeof obj.taskId !== 'string') return null;
  const ralphLoop = obj.ralphLoop as Record<string, unknown> | null | undefined;
  if (!ralphLoop || typeof ralphLoop !== 'object') return null;
  const status = ralphLoop.status;
  if (status !== 'running' && status !== 'paused') return null;
  const currentIteration = typeof ralphLoop.currentIteration === 'number'
    ? ralphLoop.currentIteration
    : 0;
  const lastIterationStartedAt = typeof ralphLoop.lastIterationStartedAt === 'number'
    ? ralphLoop.lastIterationStartedAt
    : 0;
  return { kind: 'duplicate_active_loop', taskId: obj.taskId, currentIteration, lastIterationStartedAt, loopStatus: status };
}

/** Render a friendly relative-time string from an epoch-ms timestamp. */
function formatRelativeTime(ms: number, nowMs = Date.now()): string {
  if (ms === 0) return 'iteration 0 (not yet started)';
  const seconds = Math.max(0, Math.round((nowMs - ms) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

/** Threshold: use filterable dropdown when option count exceeds this */
const FILTERABLE_THRESHOLD = 5;

/**
 * Playbook ids (relative paths) that gate the other-author warning. Both
 * issue-delivery playbooks expose `allowOtherAuthors`; the playbooks enforce
 * the author filter, and this UI gate makes sure the user has acknowledged
 * the prompt-injection risk before opting in.
 */
const OTHER_AUTHOR_WARNING_PLAYBOOK_IDS: ReadonlySet<string> = new Set([
  'implement-github-issue.md',
  'parallel-issue-batch.md',
]);
const SUPPRESS_OTHER_AUTHOR_WARNING_KEY = 'kookr:suppressOtherAuthorWarning';

function TagIcon({ tag }: { tag: 'workflow' | 'loopable' }): React.ReactElement {
  if (tag === 'loopable') {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M4.1 5.1A4.5 4.5 0 0 1 12.3 4" />
        <path d="M12.3 4V1.8" />
        <path d="M12.3 4h-2.2" />
        <path d="M11.9 10.9A4.5 4.5 0 0 1 3.7 12" />
        <path d="M3.7 12v2.2" />
        <path d="M3.7 12h2.2" />
      </svg>
    );
  }

  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="4" cy="4" r="1.6" />
      <circle cx="12" cy="4" r="1.6" />
      <circle cx="8" cy="12" r="1.6" />
      <path d="M5.4 4h5.2" />
      <path d="M4.9 5.2 7.1 10.6" />
      <path d="M11.1 5.2 8.9 10.6" />
    </svg>
  );
}

function PinIcon({ pinned }: { pinned: boolean }): React.ReactElement {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={pinned ? 'filled' : ''}>
      <path d="M5.4 2.4h5.2l-.8 3 2.2 2.2v1.2H8.8L8 14 6.8 8.8H4V7.6l2.2-2.2-.8-3Z" />
    </svg>
  );
}

function ScopeBadge({ scope }: { scope: PlaybookScope }): React.ReactElement | null {
  if (scope === 'project') return null;
  const label = scope === 'plugin' ? 'plugin' : 'user';
  const title = scope === 'plugin'
    ? 'Bundled with kookr-toolkit — visible in every project.'
    : 'From ~/.kookr/playbooks — visible in every project.';
  return (
    <span className={`playbook-scope-badge playbook-scope-${scope}`} title={title}>
      {label}
    </span>
  );
}

function renderPlaybookTags(tags: string[]): React.ReactNode {
  const visible = tags.filter((tag): tag is 'workflow' | 'loopable' => tag === 'workflow' || tag === 'loopable');
  if (visible.length === 0) return null;
  return (
    <span className="playbook-tags">
      {visible.map((tag) => (
        <span
          key={tag}
          className={`playbook-tag playbook-tag-${tag}`}
          title={tag === 'loopable' ? 'Loopable workflow' : 'Workflow playbook'}
        >
          <span className="playbook-tag-icon">
            <TagIcon tag={tag} />
          </span>
          {tag}
        </span>
      ))}
    </span>
  );
}

interface Props {
  send: (msg: ClientMessage) => boolean;
  onClose: () => void;
  cwd: string;
  /** CWD whose .kookr/playbooks catalog was used to list this browser. */
  playbookSourceCwd?: string;
  /** CWD where launches should execute. */
  taskTargetCwd?: string;
  /** When set, auto-select this playbook for relaunch. */
  relaunchPlaybookId?: string;
  /** Parameter values to pre-fill when relaunching a playbook task. */
  relaunchParameterValues?: Record<string, string>;
  /**
   * Exact playbook resource the relaunched task executed. When present, the
   * relaunch preselect matches this resource identity (id + scope + sourceCwd)
   * rather than id alone, so a later same-id playbook in a higher-precedence
   * tier can never be silently substituted (issue #2892).
   */
  relaunchPlaybookSource?: PlaybookSourceIdentity;
  /** Original task id retained across editable playbook relaunch fields. */
  relaunchParentTaskId?: string;
  /** When launched from a project detail drawer, pre-fill source-matching params */
  projectContext?: ProjectSummary;
  /** Update the execution target without leaving the selected playbook detail. */
  onTaskTargetCwdChange?: (cwd: string) => void;
  /**
   * Switch the parent dialog back to the manual tab so the user can edit the
   * cwd. The "Change…" link in the resolved-cwd label invokes this.
   */
  onRequestEditCwd?: () => void;
  /** Shared Grok preflight from the parent Launch dialog, when already fetched. */
  grokAuth?: GrokAuthStatusResponse | null;
}

/** At most this many missing names are listed; the rest collapse into "and N more". */
const MAX_LISTED_MISSING_PLAYBOOKS = 5;

/**
 * Issue #3764: the project tier is read from the checkout on disk, so a
 * checkout parked on an old branch silently lacks playbooks already merged to
 * the default branch, and a search for one returns "No playbooks match". This
 * notice names them and says why. Exported for tests.
 */
export function CheckoutMissingPlaybooksNotice({
  missing,
}: {
  missing: CheckoutMissingPlaybooks | null;
}): React.ReactElement | null {
  if (!missing || missing.missing.length === 0) return null;
  const count = missing.missing.length;
  const listed = missing.missing.slice(0, MAX_LISTED_MISSING_PLAYBOOKS);
  const more = count - listed.length;
  return (
    <div className="playbook-relaunch-note playbook-checkout-missing" role="status">
      {count === 1 ? '1 playbook' : `${count} playbooks`} on <code>{missing.defaultBranchRef}</code>{' '}
      {count === 1 ? 'is' : 'are'} not in this checkout
      {missing.checkoutBranch ? (
        <>, which is on <code>{missing.checkoutBranch}</code></>
      ) : null}
      :
      <ul className="playbook-checkout-missing-names">
        {listed.map((name) => (
          <li key={name}><code>{name}</code></li>
        ))}
        {more > 0 && <li>and {more} more</li>}
      </ul>
      <div className="playbook-checkout-missing-hint">Update this checkout to list them.</div>
    </div>
  );
}

function ResolvedCwdLabel({
  cwd,
  overrideCwd,
  playbookSourceCwd,
  onRequestEdit,
}: {
  cwd: string;
  /** When set, the playbook's own `cwd:` overrides the dialog cwd. */
  overrideCwd?: string;
  playbookSourceCwd?: string;
  onRequestEdit?: () => void;
}): React.ReactElement {
  const effective = overrideCwd ?? cwd;
  const showSource = playbookSourceCwd !== undefined && playbookSourceCwd !== effective;
  return (
    <div className="playbook-resolved-cwd">
      {showSource && (
        <>
          <span className="playbook-resolved-cwd-label">Playbooks from:</span>
          <span
            className={`project-badge color-${projectColor(playbookSourceCwd)}`}
            title={playbookSourceCwd}
          >
            {projectLabel(playbookSourceCwd)}
          </span>
          <span className="playbook-resolved-cwd-path" title={playbookSourceCwd}>
            {playbookSourceCwd}
          </span>
        </>
      )}
      <span className="playbook-resolved-cwd-label">Running in:</span>
      <span className={`project-badge color-${projectColor(effective)}`} title={effective}>
        {projectLabel(effective)}
      </span>
      <span className="playbook-resolved-cwd-path" title={effective}>{effective}</span>
      {overrideCwd !== undefined ? (
        <span
          className="playbook-resolved-cwd-override"
          title={`This playbook pins its working directory to ${overrideCwd}, overriding the project default.`}
        >
          <span aria-hidden="true">ⓘ </span>overridden by playbook
        </span>
      ) : (
        onRequestEdit && (
          <button
            type="button"
            className="link-button playbook-resolved-cwd-change"
            onClick={onRequestEdit}
          >
            Change…
          </button>
        )
      )}
    </div>
  );
}

/** User-guide Playbooks section on the default branch. */
export const PLAYBOOKS_USER_GUIDE_URL =
  'https://github.com/kookr-ai/kookr/blob/main/docs/user-guide.md#playbooks';

/** Playbook authoring schema reference on the default branch. */
export const PLAYBOOKS_AUTHORING_REFERENCE_URL =
  'https://github.com/kookr-ai/kookr/blob/main/docs/reference/playbooks.md';

export function PlaybookBrowser({
  send,
  onClose,
  cwd,
  playbookSourceCwd,
  taskTargetCwd,
  relaunchPlaybookId,
  relaunchParameterValues,
  relaunchPlaybookSource,
  relaunchParentTaskId,
  projectContext,
  onTaskTargetCwdChange,
  onRequestEditCwd,
  grokAuth = null,
}: Props) {
  const {
    playbooks,
    playbooksLoading,
    playbooksCheckoutMissing,
    availableAgentTypes,
    defaultAgentType,
    projectSummaries,
    hostCapabilities,
    roundRobinIndex,
  } = useKookrStore(useShallow((state) => ({
    playbooks: state.playbooks,
    playbooksLoading: state.playbooksLoading,
    playbooksCheckoutMissing: state.playbooksCheckoutMissing,
    availableAgentTypes: state.availableAgentTypes,
    defaultAgentType: state.defaultAgentType,
    projectSummaries: state.projectSummaries,
    hostCapabilities: state.hostCapabilities,
    roundRobinIndex: state.roundRobinIndex,
  })));
  const agentOptions = buildAgentSelectionOptions(availableAgentTypes);
  const [selected, setSelected] = useState<Playbook | null>(null);
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const [resolvedOptions, setResolvedOptions] = useState<Record<string, PlaybookParameterOption[]>>({});
  const [search, setSearch] = useState('');
  const [showLoopableOnly, setShowLoopableOnly] = useState(false);
  const [focusIdx, setFocusIdx] = useState(-1);
  const [launchMode, setLaunchMode] = useState<'standard' | 'looped'>('standard');
  // Playbook chain bounds (RFC rfc-playbook-chains). Either one filled in makes
  // a standard launch repeat itself as a chain of tasks.
  const [repeatIterations, setRepeatIterations] = useState('');
  const [repeatHours, setRepeatHours] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [conflict, setConflict] = useState<RalphLoopConflict | null>(null);
  // Clear the conflict whenever a key-affecting input changes — otherwise
  // the next Replace click would send a key that doesn't match the
  // replacedTaskId and the server would 400 with replacedTaskId_key_mismatch.
  // The user has effectively "moved on" from this conflict; let them start
  // fresh with the new key.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (conflict !== null) setConflict(null);
  }, [paramValues]);
  const [pinnedIds, setPinnedIds] = useState<Set<string>>(() => usageTracker.getPinned());
  const [agentType, setAgentType] = useState<AgentSelection>(() =>
    defaultAgentType || 'claude-code'
  );
  // Per-launch effort/model pins (same pickers and persistence as the manual
  // Launch tab). "" means "Agent default" and is omitted from the payload.
  const [initialPins] = useState(() => restoreLastLaunchPins(agentType));
  const [effort, setEffort] = useState(initialPins.effort);
  const [model, setModel] = useState(initialPins.model);
  const availableAgentTypeIds = availableAgentTypes.map((entry) => entry.type);
  const grokAuthBlocksLaunch = shouldDisableLaunchForGrokAuth(
    agentType,
    grokAuth?.launchWouldRefuse === true,
    availableAgentTypeIds,
    grokAuth?.roundRobinIndex ?? 0,
  );
  const showGrokAuthBanner = shouldShowGrokAuthBanner(
    agentType,
    grokAuth?.status,
    availableAgentTypeIds,
    grokAuth?.roundRobinIndex ?? 0,
  );
  const quotaWarning = useLaunchQuotaWarning(
    agentType,
    grokAuth ? !grokAuth.launchWouldRefuse : undefined,
  );
  const [showOtherAuthorWarning, setShowOtherAuthorWarning] = useState(false);
  const [suppressOtherAuthorWarning, setSuppressOtherAuthorWarning] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const effectivePlaybookSourceCwd = (playbookSourceCwd ?? cwd).trim();
  const effectiveTaskTargetCwd = (taskTargetCwd ?? cwd).trim();
  const usesSplitLaunchFields = Boolean(playbookSourceCwd || taskTargetCwd || projectContext);

  // When a relaunch carried a source identity but the exact resource is gone
  // from the catalog (removed, edited to a new digest, or shadowed by a same-id
  // playbook in a higher tier), we refuse to silently substitute the current
  // winner and instead ask for an explicit reselection (issue #2892).
  const [relaunchUnavailable, setRelaunchUnavailable] =
    useState<'missing-identity' | 'unavailable' | null>(null);

  // Auto-select the relaunched playbook once its catalog has loaded. We lock
  // `relaunchAppliedRef` ONLY on a successful match: a no-match against the
  // current snapshot may just mean a stale catalog (e.g. a different cwd's
  // playbooks are still in the store while the dialog's own fetch is in
  // flight), so we must stay eligible to re-resolve when the correct catalog
  // arrives. Locking on no-match would freeze a transient miss into a permanent
  // wrong "unavailable" state.
  const relaunchAppliedRef = useRef(false);
  useEffect(() => {
    if (!relaunchPlaybookId || playbooksLoading || playbooks.length === 0 || relaunchAppliedRef.current) {
      return;
    }
    // Match the exact recorded resource (id + scope + sourceCwd) so a same-id
    // playbook in a higher-precedence tier can't be silently substituted
    // (issue #2892). Fall back to id-only for legacy tasks that predate
    // source-identity tracking — those carry no identity to match on.
    const match = relaunchPlaybookSource
      ? playbooks.find((pb) => isSamePlaybookResource(pb, relaunchPlaybookSource))
      : playbooks.find((pb) => pb.id === relaunchPlaybookId);
    if (match) {
      relaunchAppliedRef.current = true;
      setRelaunchUnavailable(null);
      setParamValues(
        mergeParamDefaults(match.parameters, relaunchParameterValues ?? {}, {
          preserveDefaultFromSnapshot: true,
        }),
      );
      setSelected(match);
      return; // skip focusing search — we're in detail view
    }
    // No match in this catalog: stay on the list so the user can choose a
    // replacement, and explain why the form did not open pre-filled. Left
    // unlocked so a later (correct) catalog can still auto-select.
    setRelaunchUnavailable(relaunchPlaybookSource ? 'unavailable' : 'missing-identity');
  }, [relaunchPlaybookId, relaunchParameterValues, relaunchPlaybookSource, playbooksLoading, playbooks]);

  // Auto-focus search when playbooks arrive
  useEffect(() => {
    if (!playbooksLoading && !selected) {
      searchRef.current?.focus();
    }
  }, [playbooksLoading, selected]);

  // Pin capability-collapsed parameters to their default. When a host-gated
  // dependency is probed `absent` the parameter renders no control, so its
  // submitted value must be the default. Collapse state depends only on the
  // selected playbook and host capabilities — `paramValues`/`setParamValues`
  // are intentionally excluded from the dependency list (see the matching
  // effect in PlaybookParameterForm and the RFC at
  // docs/rfc/rfc-capability-gated-playbook-params.md).
  useEffect(() => {
    if (!selected) return;
    for (const param of selected.parameters) {
      if (!param.gatedBy || param.default == null) continue;
      if (!HOST_COLLAPSIBLE_DEPENDENCIES.has(param.gatedBy)) continue;
      if (hostCapabilities[param.gatedBy] !== 'absent') continue;
      setParamValues((prev) =>
        (prev[param.name] ?? '') === param.default ? prev : { ...prev, [param.name]: param.default! },
      );
    }
  }, [selected, hostCapabilities]); // eslint-disable-line react-hooks/exhaustive-deps

  // Resolve dynamic sources when a playbook is selected
  useEffect(() => {
    if (!selected) {
      setResolvedOptions({});
      return;
    }

    let cancelled = false;
    const paramsWithSource = selected.parameters.filter((p) => p.source);
    if (paramsWithSource.length === 0) {
      setResolvedOptions({});
      return;
    }

    Promise.all(
      paramsWithSource.map(async (param) => {
        const sourceOpts = await resolveParameterSource(param.source!, projectSummaries);
        const merged = mergeSourceAndStaticOptions(sourceOpts, param.options);
        return { name: param.name, options: merged };
      }),
    ).then((results) => {
      if (cancelled) return;
      const resolved: Record<string, PlaybookParameterOption[]> = {};
      for (const { name, options } of results) {
        resolved[name] = options;
      }
      setResolvedOptions(resolved);
    }).catch(() => {
      if (!cancelled) setResolvedOptions({});
    });

    return () => { cancelled = true; };
  }, [selected, projectSummaries]);

  // Sorted + filtered playbooks: while searching, card-text matches before
  // instructions-only matches; then pinned, then recently used, then alphabetical
  const sortedPlaybooks = useMemo(() => {
    const recent = usageTracker.getRecent();

    let filtered = showLoopableOnly
      ? playbooks.filter((pb) => pb.tags.includes('loopable'))
      : playbooks;
    // While a search is active, playbooks whose card text matches come before
    // those that only mention a search word in their instructions — ahead of
    // pinned and recent, so a pinned playbook with a passing mention cannot
    // outrank the playbook the operator is looking for.
    const searchWords = playbookSearchWords(search);
    const matchTier = new Map<Playbook, PlaybookMatchTier>();
    if (searchWords.length > 0) {
      filtered = filtered.filter((pb) => {
        const tier = matchPlaybookSearch(pb, searchWords);
        if (tier === null) return false;
        matchTier.set(pb, tier);
        return true;
      });
    }

    return [...filtered].sort((a, b) => {
      // The map is empty when nothing is searched, so every playbook ties here.
      const tierDiff =
        (matchTier.get(a) ?? PLAYBOOK_MATCH_CARD) - (matchTier.get(b) ?? PLAYBOOK_MATCH_CARD);
      if (tierDiff !== 0) return tierDiff;

      const aPinned =
        pinnedIds.has(snapshotKey(a.id, a.sourceCwd)) || pinnedIds.has(a.id);
      const bPinned =
        pinnedIds.has(snapshotKey(b.id, b.sourceCwd)) || pinnedIds.has(b.id);
      if (aPinned !== bPinned) return aPinned ? -1 : 1;

      const aRecent = recent.findIndex((k) => matchesUsageKey(k, a.id, a.sourceCwd));
      const bRecent = recent.findIndex((k) => matchesUsageKey(k, b.id, b.sourceCwd));
      const aHasRecent = aRecent !== -1;
      const bHasRecent = bRecent !== -1;
      if (aHasRecent !== bHasRecent) return aHasRecent ? -1 : 1;
      if (aHasRecent && bHasRecent) return aRecent - bRecent;

      return a.name.localeCompare(b.name);
    });
  }, [playbooks, search, pinnedIds, showLoopableOnly]);

  useEffect(() => {
    setFocusIdx(-1);
  }, [search]);

  // Scroll focused item into view
  useEffect(() => {
    if (focusIdx >= 0 && listRef.current) {
      const cards = listRef.current.querySelectorAll('.playbook-card');
      cards[focusIdx]?.scrollIntoView({ block: 'nearest' });
    }
  }, [focusIdx]);

  /** Get effective options for a parameter (resolved source + static, or just static) */
  function getEffectiveOptions(paramName: string, staticOptions?: PlaybookParameterOption[]): PlaybookParameterOption[] | undefined {
    const resolved = resolvedOptions[paramName];
    if (resolved) return resolved; // already merged during resolution
    return staticOptions;
  }

  function handleUse(playbook: Playbook) {
    const snapshot = usageTracker.getParamSnapshot(playbook.id, playbook.sourceCwd);
    const defaults = mergeParamDefaults(playbook.parameters, snapshot);

    // Pre-fill from project context: for params with source: tracked-projects,
    // project context wins over param history (the user explicitly clicked
    // "Playbook task" from this project's drawer)
    if (projectContext) {
      for (const param of playbook.parameters) {
        if (param.source === 'tracked-projects') {
          defaults[param.name] = projectContext.displayName;
        }
      }
    }

    setParamValues(defaults);
    setLaunchMode('standard');
    setRelaunchUnavailable(null);
    setSelected(playbook);
  }

  function handleBack() {
    setSelected(null);
    setParamValues({});
    setResolvedOptions({});
    setLaunchMode('standard');
    setTimeout(() => searchRef.current?.focus(), 0);
  }

  /**
   * Whether to gate this launch behind the other-author warning. True when
   * an issue-delivery playbook is opting into other-author issues
   * AND the user has not previously dismissed the warning permanently.
   */
  function needsOtherAuthorWarning(): boolean {
    if (!selected) return false;
    if (!OTHER_AUTHOR_WARNING_PLAYBOOK_IDS.has(selected.id)) return false;
    if (paramValues.allowOtherAuthors !== 'true') return false;
    return localStorage.getItem(SUPPRESS_OTHER_AUTHOR_WARNING_KEY) !== '1';
  }

  function handleLaunch(e: React.FormEvent) {
    e.preventDefault();
    if (!selected) return;
    if (!canLaunch()) return;
    if (needsOtherAuthorWarning()) {
      setSuppressOtherAuthorWarning(false);
      setShowOtherAuthorWarning(true);
      return;
    }
    void proceedLaunch();
  }

  async function confirmOtherAuthorWarning() {
    if (suppressOtherAuthorWarning) {
      localStorage.setItem(SUPPRESS_OTHER_AUTHOR_WARNING_KEY, '1');
    }
    setShowOtherAuthorWarning(false);
    await proceedLaunch();
  }

  async function proceedLaunch() {
    if (!selected) return;
    setSubmitting(true);
    usageTracker.recordLaunch(selected.id, selected.sourceCwd);
    usageTracker.recordParams(selected.id, selected.sourceCwd, paramValues);
    const trimmedCwd = effectiveTaskTargetCwd;
    if (trimmedCwd) recentPaths.add(trimmedCwd);
    const excerpt = selected.name.slice(0, 40) + (selected.name.length > 40 ? '…' : '');
    const launchPayload = buildPlaybookLaunchPayload(selected.id);
    if (launchMode === 'looped') {
      try {
        const { ok, status, body } = await launchLoopedPlaybook(launchPayload);
        if (!ok) {
          // 409 with a recognized conflict shape → show the in-place dialog
          // so the user can replace the old loop or attach to it. Old
          // backends won't return `conflictKind`, so we fall through.
          if (status === 409) {
            const detected = parseRalphLoopConflict(body);
            if (detected) {
              setConflict(detected);
              setSubmitting(false);
              return;
            }
          }
          useKookrStore.getState().handleAlert(
            '',
            `Could not start looped playbook: ${(body.error as string | undefined) ?? `HTTP ${status}`}. ${excerpt}`,
            'error',
          );
          setSubmitting(false);
          return;
        }
        saveLastLaunchPins(effort, model);
        useKookrStore.getState().handleAlert('', `Starting looped playbook: ${excerpt}`, 'info');
      } catch (err) {
        useKookrStore.getState().handleAlert(
          '',
          `Could not start looped playbook: ${err instanceof Error ? err.message : String(err)}. ${excerpt}`,
          'error',
        );
        setSubmitting(false);
        return;
      }
    } else {
      const chain = relaunchParentTaskId ? { ok: true as const, value: undefined } : parseRepeatInputs(repeatIterations, repeatHours);
      if (!chain.ok) {
        useKookrStore.getState().handleAlert('', chain.error, 'error');
        setSubmitting(false);
        return;
      }
      const sent = send({
        type: 'launchPlaybook',
        ...launchPayload,
        ...(chain.value ? { chain: chain.value } : {}),
      });
      if (sent) {
        saveLastLaunchPins(effort, model);
        useKookrStore.getState().handleAlert('', `${chain.value ? 'Starting chain' : 'Starting task'}: ${excerpt}`, 'info');
      } else {
        useKookrStore.getState().handleAlert(
          '',
          `Could not start task: not connected. ${excerpt}`,
          'error',
        );
        setSubmitting(false);
        return;
      }
    }
    onClose();
  }

  async function handleReplace() {
    if (!selected || !conflict || conflict.kind !== 'duplicate_active_loop') return;
    setSubmitting(true);
    const excerpt = selected.name.slice(0, 40) + (selected.name.length > 40 ? '…' : '');
    try {
      const { ok, status, body } = await replaceRalphLoopWithNew(
        conflict.taskId,
        buildPlaybookLaunchPayload(selected.id),
      );
      if (!ok) {
        if (status === 409) {
          const detected = parseRalphLoopConflict(body);
          if (detected) {
            setConflict(detected);
            setSubmitting(false);
            return;
          }
        }
        useKookrStore.getState().handleAlert(
          '',
          `Could not replace looped playbook: ${(body.error as string | undefined) ?? `HTTP ${status}`}. ${excerpt}`,
          'error',
        );
        setSubmitting(false);
        return;
      }
      useKookrStore.getState().handleAlert(
        '',
        `Replaced looped playbook: ${excerpt}`,
        'info',
      );
      setConflict(null);
      onClose();
    } catch (err) {
      useKookrStore.getState().handleAlert(
        '',
        `Could not replace looped playbook: ${err instanceof Error ? err.message : String(err)}. ${excerpt}`,
        'error',
      );
      setSubmitting(false);
    }
  }

  function handleOpenExisting() {
    if (!conflict || conflict.kind !== 'duplicate_active_loop') return;
    useKookrStore.getState().selectAgent(conflict.taskId);
    setConflict(null);
    onClose();
  }

  function handleRetryAfterPluginChange() {
    if (!conflict || conflict.kind !== 'standalone_ralph_plugin') return;
    setConflict(null);
    void proceedLaunch();
  }

  function canLaunch(): boolean {
    if (!selected) return false;
    if (submitting) return false;
    if (usesSplitLaunchFields && (!effectivePlaybookSourceCwd || !effectiveTaskTargetCwd)) return false;
    if (launchMode === 'looped' && (!selected.tags.includes('loopable') || !selected.effectiveLoop || selected.loopValidationError)) {
      return false;
    }
    if (grokAuthBlocksLaunch) {
      return false;
    }
    return selected.parameters
      .filter((p) => p.required)
      .every((p) => (paramValues[p.name] ?? '').trim() !== '');
  }

  function buildPlaybookLaunchPayload(playbookPath: string) {
    const selectedSourceCwd = selected?.sourceCwd.trim();
    const pinnedCwd = selected?.cwd?.trim();
    const targetCwd = effectiveTaskTargetCwd;
    const payloadTargetCwd = pinnedCwd || targetCwd;
    const sourceDiffersFromTarget = Boolean(selectedSourceCwd && selectedSourceCwd !== targetCwd);
    const shouldSendSplitFields = usesSplitLaunchFields || sourceDiffersFromTarget;
    const sourceCwd = usesSplitLaunchFields
      ? effectivePlaybookSourceCwd
      : selectedSourceCwd || effectivePlaybookSourceCwd;
    const base = {
      playbookPath,
      parameterValues: paramValues,
      agentType,
      ...optionalLaunchPins(effort, model),
      ...(relaunchParentTaskId ? { parentTaskId: relaunchParentTaskId } : {}),
      ...(selected?.scope ? { scope: selected.scope } : {}),
    };
    if (!shouldSendSplitFields) {
      return {
        ...base,
        cwd,
      };
    }
    return {
      ...base,
      playbookSourceCwd: sourceCwd,
      taskTargetCwd: payloadTargetCwd,
      ...(projectContext?.project && !pinnedCwd ? { projectId: projectContext.project } : {}),
    };
  }

  function handleTogglePin(e: React.MouseEvent, playbook: Playbook) {
    e.stopPropagation();
    usageTracker.togglePin(playbook.id, playbook.sourceCwd);
    setPinnedIds(usageTracker.getPinned());
  }

  function handleListKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setFocusIdx((prev) => Math.min(prev + 1, sortedPlaybooks.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (focusIdx <= 0) {
        setFocusIdx(-1);
        searchRef.current?.focus();
      } else {
        setFocusIdx((prev) => prev - 1);
      }
    } else if (e.key === 'Enter' && focusIdx >= 0) {
      e.preventDefault();
      handleUse(sortedPlaybooks[focusIdx]);
    }
  }

  function handleSearchKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown' && sortedPlaybooks.length > 0) {
      e.preventDefault();
      setFocusIdx(0);
      listRef.current?.focus();
    }
  }

  // --- Detail view (selected playbook) ---
  if (selected) {
    const isLoopable = selected.tags.includes('loopable');
    const loopDisabledReason = selected.loopValidationError
      ?? (!isLoopable ? 'Looping unavailable: this playbook is not tagged loopable.' : '');

    return (
      <>
      <form onSubmit={handleLaunch}>
        <div className="playbook-detail-header">
          <button type="button" className="btn-xs" onClick={handleBack}>
            Back
          </button>
          <span className="playbook-detail-name">{selected.name}</span>
          <ScopeBadge scope={selected.scope} />
          {renderPlaybookTags(selected.tags)}
        </div>
        {selected.description && <p className="playbook-detail-desc">{selected.description}</p>}
        <ResolvedCwdLabel
          cwd={cwd}
          overrideCwd={selected.cwd ?? undefined}
          playbookSourceCwd={usesSplitLaunchFields ? effectivePlaybookSourceCwd : undefined}
          onRequestEdit={onRequestEditCwd}
        />
        {usesSplitLaunchFields && !selected.cwd && onTaskTargetCwdChange && (
          <label className="playbook-param playbook-target-cwd-field">
            Target directory
            <input
              type="text"
              value={effectiveTaskTargetCwd}
              onChange={(e) => onTaskTargetCwdChange(e.target.value)}
              placeholder="~/project"
              required
            />
          </label>
        )}

        <div className="launch-mode-toggle playbook-launch-mode" role="group" aria-label="Playbook launch mode">
          <button
            type="button"
            className={`launch-mode-option${launchMode === 'standard' ? ' active' : ''}`}
            aria-pressed={launchMode === 'standard'}
            onClick={() => setLaunchMode('standard')}
          >
            Run
          </button>
          <button
            type="button"
            className={`launch-mode-option${launchMode === 'looped' ? ' active' : ''}`}
            aria-pressed={launchMode === 'looped'}
            disabled={Boolean(loopDisabledReason)}
            title={loopDisabledReason || 'Run this playbook in a bounded loop'}
            onClick={() => setLaunchMode('looped')}
          >
            Run looped
          </button>
        </div>

        {loopDisabledReason && (
          <div className="playbook-loop-disabled">{loopDisabledReason}</div>
        )}

        {launchMode === 'standard' && !relaunchParentTaskId && (
          <div className="playbook-repeat" role="group" aria-label="Repeat as a chain">
            <span className="playbook-repeat-title" title="Kookr launches the next iteration itself each time one completes, until either limit is reached. Leave both empty to run once.">
              Repeat
            </span>
            <label>
              <span>Iterations</span>
              <input
                type="number"
                min={1}
                max={200}
                step={1}
                inputMode="numeric"
                value={repeatIterations}
                onChange={(e) => setRepeatIterations(e.target.value)}
                placeholder="once"
                aria-label="Number of iterations"
              />
            </label>
            <label>
              <span>For hours</span>
              <input
                type="number"
                min={0.1}
                max={168}
                // "any": a numeric step would count from `min` and make the
                // browser reject whole hours like 6 or 8.
                step="any"
                inputMode="decimal"
                value={repeatHours}
                onChange={(e) => setRepeatHours(e.target.value)}
                placeholder="no limit"
                aria-label="Repeat for this many hours"
              />
            </label>
          </div>
        )}

        {launchMode === 'looped' && selected.effectiveLoop && (
          <div className="playbook-loop-bounds" role="group" aria-label="Loop bounds">
            <div>
              <span>Max iterations</span>
              <strong>{selected.effectiveLoop.iterationCap}</strong>
              <em>{selected.effectiveLoop.sources.iterationCap === 'playbook' ? 'From playbook' : 'Default'}</em>
            </div>
            <div>
              <span>Stop after no changes</span>
              <strong>{selected.effectiveLoop.zeroDiffConsecutiveIterations ?? 'Off'}</strong>
              <em>{selected.effectiveLoop.sources.zeroDiffConsecutiveIterations ? 'From playbook' : 'Not configured'}</em>
            </div>
            <div>
              <span>Cost cap</span>
              <strong>{selected.effectiveLoop.costCapUsd !== undefined ? `$${selected.effectiveLoop.costCapUsd}` : 'Off'}</strong>
              <em>{selected.effectiveLoop.sources.costCapUsd === 'playbook' ? 'Observed spend from playbook' : 'Default observed spend when usage is available'}</em>
            </div>
          </div>
        )}

        {selected.parameters.length > 0 && (
          <div className="playbook-params">
            {selected.parameters.map((param) => {
              const options = getEffectiveOptions(param.name, param.options);
              const isSelect = param.type === 'select' && options && options.length > 0;
              const useFilterable = isSelect && options.length > FILTERABLE_THRESHOLD;
              // A host-gated parameter whose dependency is probed `absent` is inert.
              // Collapse it (hide control, pin value to default) when it has a
              // default to pin to; otherwise leave the control plus annotation.
              // Project-cwd capabilities such as `evolution-config` are
              // validated at launch after `projectCwd` has been resolved.
              const gatedAbsent = param.gatedBy != null
                && HOST_COLLAPSIBLE_DEPENDENCIES.has(param.gatedBy)
                && hostCapabilities[param.gatedBy] === 'absent';
              const collapsed = gatedAbsent && param.default != null;
              const noteId = `playbook-param-gated-${param.name}`;
              // Annotation lives OUTSIDE the <label> so its text does not get
              // concatenated into the control's accessible name; the control
              // references it via aria-describedby instead.
              return (
                <div key={param.name} className="playbook-param-row">
                  <label className="playbook-param">
                    <span className="playbook-param-name">
                      {param.name}
                      {param.required && <span className="playbook-required">*</span>}
                    </span>
                    {collapsed ? null : useFilterable ? (
                      <FilterableSelect
                        options={options}
                        value={paramValues[param.name] ?? ''}
                        onChange={(v) =>
                          setParamValues((prev) => ({ ...prev, [param.name]: v }))
                        }
                        placeholder={param.description}
                      />
                    ) : isSelect ? (
                      <select
                        value={paramValues[param.name] ?? ''}
                        onChange={(e) =>
                          setParamValues((prev) => ({ ...prev, [param.name]: e.target.value }))
                        }
                        aria-describedby={gatedAbsent ? noteId : undefined}
                      >
                        <option value="">— Select —</option>
                        {options.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    ) : param.type === 'textarea' ? (
                      <textarea
                        rows={3}
                        value={paramValues[param.name] ?? ''}
                        onChange={(e) =>
                          setParamValues((prev) => ({ ...prev, [param.name]: e.target.value }))
                        }
                        placeholder={param.description}
                        aria-describedby={gatedAbsent ? noteId : undefined}
                      />
                    ) : (
                      <input
                        type="text"
                        value={paramValues[param.name] ?? ''}
                        onChange={(e) =>
                          setParamValues((prev) => ({ ...prev, [param.name]: e.target.value }))
                        }
                        placeholder={param.description}
                        aria-describedby={gatedAbsent ? noteId : undefined}
                      />
                    )}
                  </label>
                  {gatedAbsent && (
                    <span
                      id={noteId}
                      className="playbook-param-gated-note"
                      role="status"
                      aria-live="polite"
                    >
                      <code>{param.gatedBy}</code> not detected on host — this parameter has no effect.
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {selected.checklist.length > 0 && (
          <div className="playbook-checklist">
            <span className="playbook-checklist-label">Checklist</span>
            <ul>
              {selected.checklist.map((item, i) => (
                <li key={i}>{item}</li>
              ))}
            </ul>
          </div>
        )}

        <AgentTypeSelector
          value={agentType}
          onChange={(next) => {
            setAgentType(next);
            const nextPins = sanitizeLaunchPins(next, effort, model);
            setEffort(nextPins.effort);
            setModel(nextPins.model);
          }}
          options={agentOptions}
          roundRobinIndex={roundRobinIndex}
          grokAuthUsable={grokAuth ? !grokAuth.launchWouldRefuse : undefined}
        />
        <LaunchEffortModelPickers
          agentType={agentType}
          effort={effort}
          model={model}
          onEffortChange={setEffort}
          onModelChange={setModel}
        />
        {showGrokAuthBanner && grokAuth?.message && (
          <GrokAuthPreflightBanner message={grokAuth.message} />
        )}
        {quotaWarning && (
          <LaunchQuotaBanner message={quotaWarning.message} />
        )}

        {conflict && (
          conflict.kind === 'duplicate_active_loop' ? (
            <div className="ralph-conflict-banner" role="alertdialog" aria-label="Loop already running">
              <div className="ralph-conflict-title">A loop is already running for this playbook.</div>
              <div className="ralph-conflict-detail">
                Task <code>{conflict.taskId.slice(0, 8)}</code>, iteration {conflict.currentIteration}.
                {' '}
                Last iteration started {formatRelativeTime(conflict.lastIterationStartedAt)}.
              </div>
              <div className="ralph-conflict-actions">
                <button
                  type="button"
                  className="btn-primary"
                  onClick={handleReplace}
                  disabled={submitting}
                >
                  Replace it (start fresh)
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={handleOpenExisting}
                  disabled={submitting}
                >
                  Open the running loop
                </button>
              </div>
              <div className="ralph-conflict-hint">
                <em>Replace it</em> stops the old agent and starts a new one with the same prompt; the
                previous conversation is not carried over. <em>Open the running loop</em> takes you to
                the existing task.
              </div>
            </div>
          ) : (
            <div className="ralph-conflict-banner" role="alertdialog" aria-label="Standalone Ralph plugin enabled">
              <div className="ralph-conflict-title">Standalone Ralph plugin is enabled.</div>
              <div className="ralph-conflict-detail">
                Kookr cannot start its Ralph loop while the standalone plugin is active because both controllers react to Stop events.
              </div>
              {conflict.matchedFiles.length > 0 && (
                <div className="ralph-conflict-detail">
                  Disable it in {conflict.matchedFiles.map((file, index) => (
                    <React.Fragment key={file}>
                      {index > 0 ? ', ' : ''}
                      <code>{file}</code>
                    </React.Fragment>
                  ))}.
                </div>
              )}
              {conflict.reasons.length > 0 && (
                <div className="ralph-conflict-hint">
                  {conflict.reasons.join('; ')}
                </div>
              )}
              <div className="ralph-conflict-actions">
                <button
                  type="button"
                  className="btn-primary"
                  onClick={handleRetryAfterPluginChange}
                  disabled={submitting}
                >
                  Retry
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setConflict(null)}
                  disabled={submitting}
                >
                  Dismiss
                </button>
              </div>
            </div>
          )
        )}
        <div className="dialog-actions">
          <button type="button" className="btn-secondary" onClick={handleBack}>
            Cancel
          </button>
          <button
            type="submit"
            className="btn-primary"
            disabled={!canLaunch() || conflict !== null}
            aria-describedby={[
              showGrokAuthBanner ? GROK_AUTH_BANNER_ID : null,
              quotaWarning ? LAUNCH_QUOTA_BANNER_ID : null,
            ].filter(Boolean).join(' ') || undefined}
          >
            {launchMode === 'looped' ? 'Launch Looped' : 'Launch Playbook'}
          </button>
        </div>
      </form>
      {showOtherAuthorWarning && (
        <ConfirmDialog
          title="Implementing issues from other authors"
          message="You're about to allow this playbook to implement issues opened by other GitHub users. Their issue body will flow into the agent's context — a known prompt-injection surface that could push the agent to take actions you did not intend. Only continue for repos and authors you trust."
          confirmLabel="Continue anyway"
          confirmClass="btn-danger"
          onConfirm={() => { void confirmOtherAuthorWarning(); }}
          onClose={() => setShowOtherAuthorWarning(false)}
        >
          <label className="confirm-dialog-checkbox">
            <input
              type="checkbox"
              checked={suppressOtherAuthorWarning}
              onChange={(e) => setSuppressOtherAuthorWarning(e.target.checked)}
            />
            Don't show this warning again
          </label>
        </ConfirmDialog>
      )}
      </>
    );
  }

  // --- Loading state ---
  if (playbooksLoading) {
    return <div className="playbook-empty">Loading playbooks...</div>;
  }

  // --- Empty state ---
  if (playbooks.length === 0) {
    return (
      <>
        <ResolvedCwdLabel
          cwd={cwd}
          playbookSourceCwd={usesSplitLaunchFields ? effectivePlaybookSourceCwd : undefined}
          onRequestEdit={onRequestEditCwd}
        />
        <CheckoutMissingPlaybooksNotice missing={playbooksCheckoutMissing} />
        <div className="playbook-empty">
          No playbooks found.
          <br />
          Create <code>.kookr/playbooks/*.md</code> in your project.
          <p className="playbook-empty-docs">
            <a
              className="playbook-empty-docs-link"
              href={PLAYBOOKS_USER_GUIDE_URL}
              target="_blank"
              rel="noopener noreferrer"
            >
              Playbooks in the user guide
            </a>
            {' · '}
            <a
              className="playbook-empty-docs-link"
              href={PLAYBOOKS_AUTHORING_REFERENCE_URL}
              target="_blank"
              rel="noopener noreferrer"
            >
              Authoring reference
            </a>
          </p>
        </div>
      </>
    );
  }

  // --- List view ---
  const recentKeys = usageTracker.getRecent();
  const loopableCount = playbooks.filter((pb) => pb.tags.includes('loopable')).length;

  return (
    <div>
      <ResolvedCwdLabel
        cwd={cwd}
        playbookSourceCwd={usesSplitLaunchFields ? effectivePlaybookSourceCwd : undefined}
        onRequestEdit={onRequestEditCwd}
      />
      <CheckoutMissingPlaybooksNotice missing={playbooksCheckoutMissing} />
      {relaunchUnavailable && (
        <div className="playbook-relaunch-note" role="status">
          {relaunchUnavailable === 'missing-identity' ? (
            <>This task predates playbook source tracking, so its exact workflow can&rsquo;t be identified. Select a playbook to relaunch.</>
          ) : (
            <>The exact playbook that ran this task (<code>{relaunchPlaybookId}</code>) is no longer available — it was removed or shadowed by a same-name playbook in another location. Select a replacement to relaunch.</>
          )}
        </div>
      )}
      <div className="playbook-search">
        <input
          ref={searchRef}
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={handleSearchKeyDown}
          placeholder="Search playbooks..."
          className="playbook-search-input"
        />
        {search && (
          <span className="playbook-search-count">
            {sortedPlaybooks.length} of {playbooks.length}
          </span>
        )}
      </div>
      {loopableCount > 0 && (
        <div className="playbook-filter-row">
          <button
            type="button"
            className={`playbook-filter${showLoopableOnly ? ' active' : ''}`}
            aria-pressed={showLoopableOnly}
            onClick={() => setShowLoopableOnly((value) => !value)}
          >
            <span className="playbook-filter-icon" aria-hidden="true">
              <TagIcon tag="loopable" />
            </span>
            Loopable workflows ({loopableCount})
          </button>
        </div>
      )}
      {sortedPlaybooks.length === 0 ? (
        <div className="playbook-empty">
          No playbooks match &ldquo;{search}&rdquo;
        </div>
      ) : (
        <div
          ref={listRef}
          className="playbook-list"
          tabIndex={-1}
          onKeyDown={handleListKeyDown}
        >
          {sortedPlaybooks.map((pb, idx) => {
            const targetCwd = pb.cwd ?? cwd;
            const isPinned =
              pinnedIds.has(snapshotKey(pb.id, pb.sourceCwd)) || pinnedIds.has(pb.id);
            const isRecent = recentKeys.some((k) => matchesUsageKey(k, pb.id, pb.sourceCwd));
            return (
              <div
                key={snapshotKey(pb.id, pb.sourceCwd)}
                className={`playbook-card${idx === focusIdx ? ' focused' : ''}`}
                onClick={() => handleUse(pb)}
              >
                <div className="playbook-card-header">
                  <span className="playbook-card-name">
                    {isPinned && (
                      <span className="playbook-pin-indicator" title="Pinned">
                        <PinIcon pinned />
                      </span>
                    )}
                    {pb.name}
                  </span>
                  <span className="playbook-card-meta">
                    {isRecent && <span className="playbook-recent-badge">recent</span>}
                    <ScopeBadge scope={pb.scope} />
                    {renderPlaybookTags(pb.tags)}
                    <span
                      className={`project-badge color-${projectColor(targetCwd)}`}
                      title={targetCwd}
                    >
                      {projectLabel(targetCwd)}
                    </span>
                    {pb.parameters.length > 0 && (
                      <span className="playbook-card-params">
                        {pb.parameters.length} param{pb.parameters.length !== 1 ? 's' : ''}
                      </span>
                    )}
                    <button
                      type="button"
                      className={`playbook-pin-btn${isPinned ? ' pinned' : ''}`}
                      onClick={(e) => handleTogglePin(e, pb)}
                      aria-label={isPinned ? 'Unpin playbook' : 'Pin playbook to top'}
                      title={isPinned ? 'Unpin' : 'Pin to top'}
                    >
                      <PinIcon pinned={isPinned} />
                    </button>
                  </span>
                </div>
                {pb.description && <div className="playbook-card-desc">{pb.description}</div>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * Turn the Repeat inputs into a chain spec. Both empty means a single run.
 * Exported for tests.
 */
export function parseRepeatInputs(
  iterationsText: string,
  hoursText: string,
): { ok: true; value: { maxIterations?: number; durationMinutes?: number } | undefined } | { ok: false; error: string } {
  const iterationsRaw = iterationsText.trim();
  const hoursRaw = hoursText.trim();
  if (iterationsRaw === '' && hoursRaw === '') return { ok: true, value: undefined };
  const value: { maxIterations?: number; durationMinutes?: number } = {};
  if (iterationsRaw !== '') {
    const n = Number(iterationsRaw);
    if (!Number.isInteger(n) || n < 1 || n > 200) return { ok: false, error: 'Iterations must be a whole number from 1 to 200.' };
    value.maxIterations = n;
  }
  if (hoursRaw !== '') {
    const h = Number(hoursRaw);
    const minutes = Math.round(h * 60);
    if (!Number.isFinite(h) || minutes < 1 || minutes > 7 * 24 * 60) return { ok: false, error: 'Hours must be between 0.1 and 168.' };
    value.durationMinutes = minutes;
  }
  return { ok: true, value };
}

