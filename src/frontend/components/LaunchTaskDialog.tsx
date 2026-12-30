import React, { useState, useRef, useEffect, useMemo, useReducer, Suspense } from 'react';
import { lazyWithReload } from '../lazy-with-reload.js';
import {
  buildAgentSelectionOptions,
  shouldDisableLaunchForGrokAuth,
  shouldShowGrokAuthBanner,
  type ClientMessage,
  type AgentType,
  type AgentSelection,
} from '../../shared/protocol.js';
import type { ProjectSummary, PlaybookSourceIdentity } from '../../shared/protocol.js';
import { useKookrStore } from '../store/useStore.js';
import { track } from '../telemetry.js';
import { RecentPaths } from '../store/recent-paths.js';
import {
  loadLaunchTaskDialogDraftForOpen,
  loadRelaunchDictationDraft, saveRelaunchDictationDraft,
  saveLaunchTaskDialogDraft,
  clearLaunchTaskDialogDraft,
  markLaunchTaskDialogDraftSubmitted,
  type LaunchTaskDialogDraft,
} from '../store/launch-task-dialog-draft.js';
import { loadLastAgentType, saveLastAgentType } from '../store/last-agent-type.js';
import { saveLastLaunchPins } from '../store/last-launch-pins.js';

import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { useEscapeToClose } from '../hooks/useEscapeToClose.js';
import { PlaybookBrowser } from './PlaybookBrowser.js';
import { AgentTypeSelector } from './AgentTypeSelector.js';
import { LaunchEffortModelPickers } from './LaunchEffortModelPickers.js';
import { optionalLaunchPins, restoreLastLaunchPins, sanitizeLaunchPins } from './launch-effort-model.js';
import { GROK_AUTH_BANNER_ID, GrokAuthPreflightBanner } from './GrokAuthPreflightBanner.js';
import { CLI_INSTALL_BANNER_ID, CliInstallGuidanceBanner } from './CliInstallGuidanceBanner.js';
import { LAUNCH_BUSY_DIRECTORY_BANNER_ID, LaunchBusyDirectoryBanner } from './LaunchBusyDirectoryBanner.js';
import { LAUNCH_DUPLICATE_BANNER_ID, LaunchDuplicateBanner } from './LaunchDuplicateBanner.js';
import { LaunchClaudeAccountPicker } from './LaunchClaudeAccountPicker.js';
import { LAUNCH_QUOTA_BANNER_ID, LaunchQuotaBanner } from './LaunchQuotaBanner.js';
import { useGrokAuthStatus } from '../hooks/useGrokAuthStatus.js';
import { useLaunchQuotaWarning } from '../hooks/useLaunchQuotaWarning.js';
import { endsWithProtectedSuffix, deriveParentRepoFromProtected } from '../../shared/contracts/worktree-protection.js';
import { buildSpawnCommand } from './spawn-command.js';
import type { ShortcutBinding } from '../../shared/contracts/shortcut-bindings.js';
import {
  findActiveLaunchDuplicate,
  findLiveTasksInDirectory,
  withLaunchTaskCwds,
  type LaunchDuplicateCandidate,
} from '../../shared/launch-duplicate.js';
import { useLaunchTaskCwds } from '../hooks/useLaunchTaskCwds.js';
import { useRecentPrompts } from '../hooks/useRecentPrompts.js';
import { RecentPromptsPicker } from './RecentPromptsPicker.js';
import { copyText, readClipboardText, looksLikeAbsoluteClipboardPath } from '../clipboard.js';
export { looksLikeAbsoluteClipboardPath } from '../clipboard.js';
import { discardDictationRecoveries, createDictationId, hasPendingDictation, listDictationRecoveries } from '../store/dictation-recovery.js';
import { OtherContextDictationRecovery } from './OtherContextDictationRecovery.js';
import { retainDictation, submitDictationDraft, acknowledgeDictationLaunch, dictationLaunchConfirmed, discardDictationDraftLinks, resumeDictationCorpusRetries, type DictationDelivery } from '../store/dictation-corpus.js';
import { DictationCorpusStatus } from './DictationCorpusStatus.js';
import { appendDictation } from '../append-dictation.js';
import { SAMPLE_LAUNCH_PROMPTS } from './sample-launch-prompts.js';
import { Icon } from './ui/index.js';

export { SAMPLE_LAUNCH_PROMPTS } from './sample-launch-prompts.js';

const VoiceInputButton = lazyWithReload(() => import('./VoiceInputButton.js').then(m => ({ default: m.VoiceInputButton })));

// Singleton so all dialog instances share the same MRU list
const recentPaths = new RecentPaths();

/** Time-to-live for the playbook list cache, in milliseconds. */
const PLAYBOOK_CACHE_TTL_MS = 30_000;

type Tab = 'manual' | 'playbooks';

/** A cwd dropdown entry: an MRU path, optionally labeled as a tracked project. */
interface CwdSuggestion {
  path: string;
  /** Display name of the tracked project this path belongs to, when known. */
  projectName?: string;
}

/**
 * Was a previously-submitted draft's launch confirmed? True when a task whose
 * display prompt matches the draft is visible in the store snapshot. Used on
 * dialog open to decide whether an optimistically-kept draft (RFC F12) can be
 * cleared. A non-match keeps the draft — the safe direction.
 */
function draftLaunchConfirmed(draft: LaunchTaskDialogDraft): boolean {
  if (draft.submittedCorpusId) return dictationLaunchConfirmed(draft.submittedCorpusId);
  const target = draft.prompt.trim();
  if (!target) return true;
  return useKookrStore.getState().agents.some(
    (agent) => (agent.description ?? '').trim() === target,
  );
}

interface Props {
  send: (msg: ClientMessage) => boolean;
  onClose: () => void;
  defaultCwd?: string;
  defaultPrompt?: string;
  defaultCriteria?: string;
  defaultAgentType?: AgentType;
  /** Original task id retained across editable relaunch fields. */
  relaunchParentTaskId?: string;
  /** When set, auto-switch to playbooks tab and pre-select this playbook (relaunch or overview chip). */
  relaunchPlaybookId?: string;
  /** Parameter values to pre-fill when relaunching a playbook task. */
  relaunchParameterValues?: Record<string, string>;
  /** Exact playbook resource the relaunched task executed, for identity-matched reselection. */
  relaunchPlaybookSource?: PlaybookSourceIdentity;
  /** When launched from a project drawer, pre-fill source-matching params */
  projectContext?: ProjectSummary;
  /** When launched from a selected project, pre-fill cwd with that project's local checkout. */
  projectCwd?: string;
  /** Which tab to show first. Palette and project-drawer entry points pass this; relaunch still forces playbooks. */
  initialTab?: Tab;
  /**
   * Prefill the Manual description without treating the open as a relaunch.
   * Overview starter chips (#3397) pass this so cwd, draft persistence, and
   * Launch stay operator-controlled — unlike `defaultPrompt`, which marks a relaunch.
   */
  seedPrompt?: string;
  sttShortcutBinding?: ShortcutBinding;
}

export function LaunchTaskDialog({ send, onClose, defaultCwd, defaultPrompt, defaultCriteria, defaultAgentType, relaunchParentTaskId, relaunchPlaybookId, relaunchParameterValues, relaunchPlaybookSource, projectContext, projectCwd, initialTab: requestedInitialTab, seedPrompt, sttShortcutBinding }: Props) {
  const serverCwd = useKookrStore((s) => s.serverCwd);
  const sttUrl = useKookrStore((s) => s.sttUrl);
  const availableAgentTypes = useKookrStore((s) => s.availableAgentTypes);
  const serverDefaultAgentType = useKookrStore((s) => s.defaultAgentType);
  const roundRobinIndex = useKookrStore((s) => s.roundRobinIndex);
  const setPlaybooksLoading = useKookrStore((s) => s.setPlaybooksLoading);
  const playbooks = useKookrStore((s) => s.playbooks);
  const playbooksLastFetchedAt = useKookrStore((s) => s.playbooksLastFetchedAt);
  const playbooksLastFetchedCwd = useKookrStore((s) => s.playbooksLastFetchedCwd);
  const hostCapabilities = useKookrStore((s) => s.hostCapabilities);
  const projectSummaries = useKookrStore((s) => s.projectSummaries);
  const agents = useKookrStore((s) => s.agents);
  const launchCwds = useLaunchTaskCwds();
  const duplicateCandidates = useMemo(
    () => withLaunchTaskCwds(agents, launchCwds),
    [agents, launchCwds],
  );
  const agentOptions = buildAgentSelectionOptions(availableAgentTypes);
  const grokAuth = useGrokAuthStatus();
  // Relaunch paths drive the form from props. In that mode we neither read
  // nor write the persisted draft — the relaunched task owns its own state.
  const isRelaunch = defaultPrompt != null || defaultCriteria != null || defaultCwd != null;
  const relaunchDraftContext = JSON.stringify([relaunchParentTaskId, defaultPrompt, defaultCriteria, defaultCwd]);
  // Resolved once per open (lazy initializer): a draft kept across an
  // optimistic submit (RFC F12) is cleared here when the launch is confirmed
  // by a matching task in the store, and restored otherwise.
  const [initialDraft] = useState(() => {
    if (isRelaunch) {
      const draft = sttUrl ? loadRelaunchDictationDraft(relaunchDraftContext) : null;
      return draft?.submittedCorpusId && dictationLaunchConfirmed(draft.submittedCorpusId) ? null : draft;
    }
    // Overview starter chips fill the description without treating the open
    // as a relaunch. Skip the stored draft so leftover prompt/criteria do
    // not ride along, and so Cancel cannot persist the canned text (#3397).
    if (seedPrompt != null) return null;
    return loadLaunchTaskDialogDraftForOpen(draftLaunchConfirmed);
  });
  // Was this dialog opened with content hydrated from a stored draft? Recorded
  // once at mount so subsequent typing (which keeps writing to storage) does
  // not flip the indicator on/off. cwd alone doesn't count — see saveLaunchTaskDialogDraft
  // for the same "cwd is auto-populated, ignore it" rationale.
  const initialHadDraft = !isRelaunch && seedPrompt == null && initialDraft != null
    && (initialDraft.prompt.trim().length > 0 || initialDraft.criteria.trim().length > 0);
  // Local checkouts of tracked projects, labeled for the cwd dropdown and
  // used as a default ahead of the server's own runtime checkout (RFC F13).
  const trackedProjectPaths = useMemo<CwdSuggestion[]>(
    () => projectSummaries.flatMap((p) =>
      p.localPath ? [{ path: p.localPath, projectName: p.displayName }] : [],
    ),
    [projectSummaries],
  );
  // `||` (not `??`) for the cwd fallback chain: a persisted empty-string cwd
  // must fall through to the recentPaths default rather than leave the field
  // blank on reopen. `projectCwd` slots above the draft so launching from a
  // project drawer overrides the persisted draft path with that project's cwd.
  // serverCwd — the supervisor's *own* runtime checkout — is deliberately the
  // LAST resort (RFC F13): it must never win while MRU entries or tracked
  // project checkouts exist.
  const resolvedInitialCwd =
    (isRelaunch ? initialDraft?.cwd : undefined) ?? defaultCwd ?? projectCwd ?? (
      initialDraft?.cwd
      || recentPaths.getAll()[0]
      || trackedProjectPaths[0]?.path
      || serverCwd
    );
  const [, refreshRecoveries] = useReducer((revision: number) => revision + 1, 0);
  const [dictationId, setDictationId] = useState(() => initialDraft?.dictationId ?? createDictationId());
  const [prompt, setPrompt] = useState(seedPrompt ?? initialDraft?.prompt ?? defaultPrompt ?? '');
  const [cwd, setCwd] = useState(resolvedInitialCwd);
  const [criteria, setCriteria] = useState(initialDraft?.criteria ?? defaultCriteria ?? '');
  const dictationScope = isRelaunch ? ['relaunch', dictationId, relaunchParentTaskId] : ['draft', dictationId];
  const dictationOwnerPrefix = `[${JSON.stringify(dictationScope)},`;
  const dictationContext = JSON.stringify([dictationScope, cwd, projectContext?.project]);
  const hiddenRecoveries = listDictationRecoveries(dictationOwnerPrefix).filter(entry =>
    entry.owner !== `${dictationContext}:prompt` && entry.owner !== `${dictationContext}:criteria`,
  );
  const [promptDictationPending, setPromptDictationPending] = useState(false);
  const [criteriaDictationPending, setCriteriaDictationPending] = useState(false);
  const dictationPending = promptDictationPending || criteriaDictationPending || hasPendingDictation(dictationOwnerPrefix);
  const [showDropdown, setShowDropdown] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(-1);
  const initialTab: Tab = relaunchPlaybookId
    ? 'playbooks'
    : requestedInitialTab ?? (projectContext ? 'playbooks' : 'manual');
  const [tab, setTab] = useState<Tab>(initialTab);
  const [submitting, setSubmitting] = useState(false);
  // Recall of recent manual-launch prompts (RFC: rfc-launch-prompt-recall).
  // Fetched once when the manual tab is shown (never on relaunch, which owns its
  // own state) so the picker can hide itself when there is no history — no
  // per-keystroke refetch. `cwd` biases the server-side ranking at fetch time.
  const recentPrompts = useRecentPrompts({
    enabled: tab === 'manual' && !isRelaunch,
    cwd,
  });
  // Agent default chain (RFC F6): explicit prop → user's last-used selection
  // (persisted on successful submit) → server default → 'claude-code'. The
  // last-used entry is skipped when it is not currently offered (e.g.
  // 'round-robin' after the server drops to a single agent).
  const [agentType, setAgentType] = useState<AgentSelection>(() => {
    if (defaultAgentType) return defaultAgentType;
    const lastUsed = loadLastAgentType();
    if (lastUsed && agentOptions.some((opt) => opt.type === lastUsed)) return lastUsed;
    return serverDefaultAgentType ?? 'claude-code';
  });
  // '' = the registry default; only sent for claude-code launches.
  const [claudeAccount, setClaudeAccount] = useState('');
  const [initialPins] = useState(() => restoreLastLaunchPins(agentType));
  const [effort, setEffort] = useState(initialPins.effort);
  const [model, setModel] = useState(initialPins.model);
  const availableAgentTypeIds = availableAgentTypes.map((entry) => entry.type);
  // Issue #3142: the server advertises zero installed CLIs. Show an additive,
  // non-blocking install nudge — the picker and Launch stay enabled since a
  // provider may exist but be undetected.
  const noAgentCliDetected = availableAgentTypes.length === 0;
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
  const [draftRestored, setDraftRestored] = useState(initialHadDraft);
  const dialogRef = useRef<HTMLDivElement>(null);
  const playbooksTabRef = useRef<HTMLButtonElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const criteriaRef = useRef<HTMLInputElement>(null);
  const cwdRef = useRef<HTMLInputElement>(null);
  const dropdownRef = useRef<HTMLUListElement>(null);
  const openedAtRef = useRef(Date.now());
  // Blocks the save effect from resurrecting the draft after a successful
  // submit sets the flag and synchronously clears the stored draft.
  const submittedRef = useRef(false);
  // Tracks the last cwd value committed by a non-typing action (MRU pick,
  // server-cwd button, or clipboard-path fill). At submit time, if the
  // current cwd matches this, the user didn't mutate after picking, so we
  // don't fire a redundant 'typed' event. If they typed *over* the picked
  // value, the values diverge and we fire 'typed' to record the override.
  const lastNonTypedCwdRef = useRef<string | null>(null);

  useEffect(() => {
    if (submittedRef.current) return;
    if (isRelaunch) {
      if (sttUrl) saveRelaunchDictationDraft(relaunchDraftContext, { prompt, cwd, criteria, dictationId });
      return;
    }
    // An unedited starter is not operator-typed content. Persist only after
    // they change the prompt or add criteria — otherwise Cancel restores the
    // canned text on the next blank open (#3397).
    if (seedPrompt != null && prompt === seedPrompt && !criteria.trim()) return;
    saveLaunchTaskDialogDraft({ prompt, cwd, criteria, ...(sttUrl ? { dictationId } : {}) });
  }, [prompt, cwd, criteria, isRelaunch, seedPrompt, dictationId, sttUrl, relaunchDraftContext]);

  useEffect(() => {
    if (initialHadDraft) {
      track({ type: 'launch_dialog_draft_restored' });
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- mount only

  useEffect(() => {
    if (tab === 'manual') promptRef.current?.focus();
  }, [tab]);
  useDialogFocus({
    dialogRef,
    initialFocusRef: initialTab === 'playbooks' ? playbooksTabRef : promptRef,
  });

  // When opening directly to playbooks, ensure the list is fetched.
  useEffect(() => {
    if (relaunchPlaybookId || initialTab === 'playbooks') {
      // The playbook catalog follows the focused project: `cwd` is seeded from
      // the project (defaultCwd ?? projectCwd ?? …), so scanning it lists the
      // project's own `.kookr/playbooks/`. Falls back to serverCwd when the
      // project cwd is empty/unresolved so we never scan `<empty>/.kookr/...`.
      // This only changes which playbooks are LISTED — getTaskTargetCwd() keeps
      // the execution cwd unchanged (catalog/target split from #209). See #1019.
      const targetCwd = cwd.trim() || serverCwd;
      // A cached `absent` capability is treated as stale so a user who just
      // installed the dependency is not stuck with a collapsed control until
      // the cache TTL expires. See rfc-capability-gated-playbook-params.md.
      const isFresh =
        playbooksLastFetchedCwd === targetCwd &&
        Date.now() - playbooksLastFetchedAt < PLAYBOOK_CACHE_TTL_MS &&
        playbooks.length > 0 &&
        !Object.values(hostCapabilities).some((c) => c === 'absent');
      if (!isFresh) {
        setPlaybooksLoading(true);
        if (!send({ type: 'listPlaybooks', cwd: targetCwd })) {
          setPlaybooksLoading(false);
        }
      }
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- run once on mount

  // MRU paths merged with tracked-project checkouts (RFC F13). MRU entries
  // keep their recency order; project paths not already in the MRU follow,
  // labeled with the project displayName. A path that is both stays in its
  // MRU slot but picks up the label.
  const allCwdSuggestions = useMemo<CwdSuggestion[]>(() => {
    const merged = new Map<string, CwdSuggestion>();
    for (const path of recentPaths.getAll()) merged.set(path, { path });
    for (const entry of trackedProjectPaths) {
      const existing = merged.get(entry.path);
      if (existing) existing.projectName = entry.projectName;
      else merged.set(entry.path, { ...entry });
    }
    return [...merged.values()];
  }, [trackedProjectPaths]);

  const suggestions = useMemo(() => {
    if (!cwd) return allCwdSuggestions;
    const query = cwd.toLowerCase();
    return allCwdSuggestions.filter((s) =>
      s.path.toLowerCase().includes(query)
      || s.projectName?.toLowerCase().includes(query),
    );
  }, [cwd, allCwdSuggestions]);

  const activeDuplicate = useMemo(
    () => findActiveLaunchDuplicate(duplicateCandidates, { prompt, cwd, agentType }),
    [duplicateCandidates, prompt, cwd, agentType],
  );
  const busyDirectoryTasks = useMemo(
    () => findLiveTasksInDirectory(duplicateCandidates, cwd),
    [duplicateCandidates, cwd],
  );
  const showBusyDirectoryBanner = busyDirectoryTasks.length > 0 && !activeDuplicate;
  const canSubmitLaunch = Boolean(prompt.trim() && cwd.trim() && !submitting && !grokAuthBlocksLaunch && !dictationPending);

  function receivePrompt(text: string, delivery: DictationDelivery) {
    retainDictation({ draftId: dictationId, field: 'prompt', context: `${dictationContext}:prompt` }, promptRef.current?.value ?? prompt, text, delivery);
    setPrompt(current => appendDictation(current, text));
    resumeDictationCorpusRetries();
  }

  function receiveCriteria(text: string, delivery: DictationDelivery) {
    retainDictation({ draftId: dictationId, field: 'criteria', context: `${dictationContext}:criteria` }, criteriaRef.current?.value ?? criteria, text, delivery);
    setCriteria(current => appendDictation(current, text));
    resumeDictationCorpusRetries();
  }

  function submitLaunch(keepAsDuplicate: boolean) {
    const trimmed = prompt.trim();
    if (!trimmed || !cwd.trim() || submitting || grokAuthBlocksLaunch || dictationPending || hasPendingDictation(dictationOwnerPrefix)) return;
    if (!keepAsDuplicate && findActiveLaunchDuplicate(duplicateCandidates, {
      prompt: trimmed,
      cwd: cwd.trim(),
      agentType,
    })) {
      return;
    }

    setSubmitting(true);
    recentPaths.add(cwd.trim());
    if (cwd.trim() !== lastNonTypedCwdRef.current) {
      track({ type: 'launch_dialog_cwd_field_used', method: 'typed' });
    }
    track({ type: 'launch_submitted', method: 'manual' });
    track({ type: 'launch_dialog_closed', submitted: true, dwellMs: Date.now() - openedAtRef.current });
    const excerpt = trimmed.slice(0, 40) + (trimmed.length > 40 ? '…' : '');
    const corpusSubmissionId = submitDictationDraft(dictationId, [
      { field: 'prompt', text: prompt },
      { field: 'criteria', text: criteria },
    ]);
    const sent = send({
      type: 'launch',
      ...(corpusSubmissionId ? { dictationSubmissionId: corpusSubmissionId } : {}),
      prompt: trimmed,
      cwd: cwd.trim(),
      criteria: criteria.trim() || undefined,
      agentType,
      ...(relaunchParentTaskId ? { parentTaskId: relaunchParentTaskId } : {}),
      ...optionalLaunchPins(effort, model),
      ...(agentType === 'claude-code' && claudeAccount ? { claudeAccount } : {}),
      ...(keepAsDuplicate
        ? { disableDedup: true, metadataIntent: 'keep_as_duplicate' as const }
        : {}),
    });
    if (!isRelaunch) {
      // An unedited starter skips the live save-effect so Cancel stays empty.
      // Persist now so a rejected launch can still restore the prompt (RFC F12).
      saveLaunchTaskDialogDraft({ prompt, cwd, criteria, ...(sttUrl ? { dictationId } : {}) });
    }
    if (sent) {
      // Set the ref *before* marking so any pending save-effect re-run sees
      // it and early-returns instead of overwriting the submitted marker.
      submittedRef.current = true;
      // RFC F12: do NOT clear the draft here — the dialog closes before the
      // server confirms the launch, and a server-side failure (e.g. missing
      // working directory) would otherwise lose the typed prompt. The marked
      // draft is reconciled on the next dialog open (cleared once a matching
      // task is visible, restored otherwise).
      if (!isRelaunch) markLaunchTaskDialogDraftSubmitted(Date.now(), corpusSubmissionId);
      else if (sttUrl) saveRelaunchDictationDraft(relaunchDraftContext, { prompt, cwd, criteria, dictationId, submittedAt: Date.now(), submittedCorpusId: corpusSubmissionId });
      saveLastAgentType(agentType);
      saveLastLaunchPins(effort, model);
      useKookrStore.getState().handleAlert('', `Launching task: ${excerpt}`, 'info');
    } else {
      if (corpusSubmissionId) acknowledgeDictationLaunch(corpusSubmissionId, undefined, 'Not connected');
      useKookrStore.getState().handleAlert(
        '',
        `Could not start task: not connected. ${excerpt}`,
        'error',
      );
    }
    resumeDictationCorpusRetries();
    onClose();
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    submitLaunch(false);
  }

  function handlePromptKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    // Cmd+Enter (macOS) / Ctrl+Enter submits the dialog, matching the
    // DetailPanel reply composer. Plain Enter still inserts a newline, and
    // IME composition (isComposing) is left to confirm the composition rather
    // than submit. submitLaunch's guards (empty prompt/cwd, already submitting)
    // still apply.
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.altKey && !e.nativeEvent.isComposing) {
      handleSubmit(e);
    }
  }

  function openExistingTask(task: LaunchDuplicateCandidate | undefined) {
    if (!task) return;
    const agentId = task.agentId;
    if (agentId) {
      useKookrStore.getState().selectAgent(agentId, task.taskId ?? task.id ?? null);
    }
    track({ type: 'launch_dialog_closed', submitted: false, dwellMs: Date.now() - openedAtRef.current });
    onClose();
  }

  const [spawnCopied, setSpawnCopied] = useState(false);
  useEffect(() => {
    if (!spawnCopied) return;
    const id = setTimeout(() => setSpawnCopied(false), 1500);
    return () => clearTimeout(id);
  }, [spawnCopied]);

  const canCopySpawn = !relaunchParentTaskId && prompt.trim().length > 0 && cwd.trim().length > 0;

  async function handleCopySpawn() {
    if (!canCopySpawn) return;
    const built = buildSpawnCommand({ prompt, cwd, agentType, criteria, claudeAccount });
    try {
      await copyText(built.command);
      setSpawnCopied(true);
      useKookrStore.getState().handleAlert(
        '',
        built.usedPromptFile
          ? 'Copied kookr spawn command. Your prompt has quotes or shell tokens, so it is written to a file and passed with --prompt-file to keep it safe.'
          : 'Copied kookr spawn command to the clipboard.',
        'info',
      );
    } catch {
      useKookrStore.getState().handleAlert(
        '',
        'Could not copy the kookr spawn command to the clipboard.',
        'error',
      );
    }
  }

  // Pull the operator's clipboard into the task description (issue #2671).
  // Fails closed: a denied read or an empty clipboard never throws, never logs
  // the contents, and never overwrites an existing prompt — it only surfaces
  // the same one-line status the copy-spawn control uses. Never auto-reads on
  // open; only this explicit click reads.
  async function handlePasteFromClipboard() {
    const text = await readClipboardText();
    const trimmed = text?.trim() ?? '';
    if (!trimmed) {
      useKookrStore.getState().handleAlert(
        '',
        'Nothing to paste — the clipboard is empty or access was denied.',
        'info',
      );
      return;
    }
    setPrompt(trimmed);
    promptRef.current?.focus();
  }

  // Fill Working directory from a copied absolute path (issue #2748). Same
  // fail-closed clipboard read as the prompt paste chip: denied/empty never
  // throws and never logs contents. Never auto-reads on dialog open.
  async function handlePasteCwdFromClipboard() {
    const text = await readClipboardText();
    const trimmed = text?.trim() ?? '';
    if (!trimmed) {
      useKookrStore.getState().handleAlert(
        '',
        'Nothing to paste — the clipboard is empty or access was denied.',
        'info',
      );
      return;
    }
    // First non-empty line only: a copied `pwd` often has a following prompt
    // or selection. Putting a newline into cwd would fail launch.
    const candidate = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? '';
    if (!looksLikeAbsoluteClipboardPath(candidate)) {
      useKookrStore.getState().handleAlert(
        '',
        'Clipboard is not a path — copy an absolute path (starts with / or ~/) and try again.',
        'info',
      );
      return;
    }
    setCwd(candidate);
    setShowDropdown(false);
    setHighlightIdx(-1);
    cwdRef.current?.focus();
    lastNonTypedCwdRef.current = candidate;
    track({ type: 'launch_dialog_cwd_field_used', method: 'paste' });
  }

  useEscapeToClose(() => {
    if (showDropdown) {
      setShowDropdown(false);
    } else {
      onClose();
    }
  });

  function discardDraft() {
    discardDictationRecoveries(dictationOwnerPrefix);
    discardDictationDraftLinks(dictationId);
    clearLaunchTaskDialogDraft();
    setDictationId(createDictationId());
    setPrompt('');
    setCriteria('');
    setDraftRestored(false);
    track({ type: 'launch_dialog_draft_discarded' });
    promptRef.current?.focus();
  }

  function selectSuggestion(path: string) {
    setCwd(path);
    setShowDropdown(false);
    setHighlightIdx(-1);
    cwdRef.current?.focus();
    lastNonTypedCwdRef.current = path;
    track({ type: 'launch_dialog_cwd_field_used', method: 'mru' });
  }

  // serverCwd is always absolute (process.cwd() from the server), so the
  // pure suffix predicate is safe — no path canonicalization needed.
  const serverCwdTarget = endsWithProtectedSuffix(serverCwd)
    ? deriveParentRepoFromProtected(serverCwd)
    : serverCwd;
  const serverCwdProtected = endsWithProtectedSuffix(serverCwd);

  function useServerCwd() {
    setCwd(serverCwdTarget);
    cwdRef.current?.focus();
    lastNonTypedCwdRef.current = serverCwdTarget;
    track({ type: 'launch_dialog_cwd_field_used', method: 'server-cwd-button' });
  }

  function handleCwdKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (!showDropdown || suggestions.length === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlightIdx((prev) => (prev + 1) % suggestions.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlightIdx((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1));
    } else if (e.key === 'Enter' && highlightIdx >= 0) {
      e.preventDefault();
      selectSuggestion(suggestions[highlightIdx].path);
    }
  }

  function getPlaybookSourceCwd(): string {
    // Catalog source follows the focused project's seeded cwd (see the
    // mount-time fetch above and #1019); falls back to serverCwd when empty.
    return cwd.trim() || serverCwd;
  }

  function getTaskTargetCwd(): string {
    if (projectContext) return cwd.trim();
    return cwd.trim() || serverCwd;
  }

  function switchToPlaybooks() {
    const targetCwd = getPlaybookSourceCwd();
    // A cached `absent` capability is treated as stale — see the mount-time
    // fetch above and rfc-capability-gated-playbook-params.md.
    const isFresh =
      playbooksLastFetchedCwd === targetCwd &&
      Date.now() - playbooksLastFetchedAt < PLAYBOOK_CACHE_TTL_MS &&
      playbooks.length > 0 &&
      !Object.values(hostCapabilities).some((c) => c === 'absent');

    setTab('playbooks');
    if (!isFresh) {
      setPlaybooksLoading(true);
      if (!send({ type: 'listPlaybooks', cwd: targetCwd })) {
        setPlaybooksLoading(false);
      }
    }
  }

  return (
    <div className="dialog-overlay">
      <div
        ref={dialogRef}
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="launch-task-dialog-title"
        tabIndex={-1}
      >
        <div className="dialog-header">
          <h3 id="launch-task-dialog-title">Launch New Task</h3>
          <button className="dialog-close" onClick={() => { track({ type: 'launch_dialog_closed', submitted: false, dwellMs: Date.now() - openedAtRef.current }); onClose(); }} aria-label="Close">&times;</button>
        </div>

        <div className="dialog-tabs">
          <button
            type="button"
            className={`dialog-tab ${tab === 'manual' ? 'active' : ''}`}
            onClick={() => setTab('manual')}
          >
            Manual
          </button>
          <button
            ref={playbooksTabRef}
            type="button"
            className={`dialog-tab ${tab === 'playbooks' ? 'active' : ''}`}
            onClick={switchToPlaybooks}
          >
            Playbooks
          </button>
        </div>

        {/* Above the tab split so the install nudge shows on both Manual and
            Playbooks — a playbook launch needs a CLI just as much (#3142). */}
        {noAgentCliDetected && <CliInstallGuidanceBanner />}

        {tab === 'manual' ? (
          <form onSubmit={handleSubmit}>
            <DictationCorpusStatus draftId={dictationId} />
            {hiddenRecoveries.map(recovery => (
              <OtherContextDictationRecovery
                key={recovery.id}
                recovery={recovery}
                fieldLabel={recovery.owner.endsWith(':criteria') ? 'criteria' : 'prompt'}
                onChange={refreshRecoveries}
                inputRef={recovery.owner.endsWith(':criteria') ? criteriaRef : promptRef}
              />
            ))}
            {dictationPending && <p className="voice-launch-pending" role="status">Finish dictation, then restore or discard incomplete text before launching.</p>}
            {draftRestored && (
              <div className="draft-restored-banner" role="status">
                <span>Restored your last draft</span>
                <button
                  type="button"
                  className="link-button"
                  onClick={discardDraft}
                  aria-label="Discard restored draft"
                >
                  Discard draft
                </button>
              </div>
            )}
            <div className="launch-prompt-field">
              <label htmlFor="launch-task-description">Task description</label>
              <div className="launch-prompt-chip-row">
                <div className="sample-prompt-chips" role="group" aria-label="Sample prompts">
                  {SAMPLE_LAUNCH_PROMPTS.map((sample) => (
                    <button
                      key={sample.id}
                      type="button"
                      className="sample-prompt-chip"
                      title={sample.prompt}
                      onClick={() => {
                        setPrompt(sample.prompt);
                        promptRef.current?.focus();
                      }}
                    >
                      {sample.label}
                    </button>
                  ))}
                </div>
                {/* Sibling of the sample-prompts group, not a member of it: this
                    is an action, so it stays outside the group a screen reader
                    announces as "Sample prompts". */}
                <button
                  type="button"
                  className="paste-prompt-chip"
                  title="Paste the clipboard into the task description"
                  aria-label="Paste from clipboard"
                  onClick={handlePasteFromClipboard}
                >
                  <Icon name="tasks" size={14} /> Paste from clipboard
                </button>
              </div>
              <RecentPromptsPicker
                entries={recentPrompts}
                currentCwd={cwd}
                onSelect={(recalled, meta) => {
                  setPrompt(recalled);
                  promptRef.current?.focus();
                  track({ type: 'launch_prompt_recall_used', cwdMatch: meta.cwdMatch, rank: meta.rank });
                }}
              />
              <div className="input-with-voice">
                <textarea
                  id="launch-task-description"
                  ref={promptRef}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  onKeyDown={handlePromptKeyDown}
                  placeholder="e.g. Fix the auth bug in login.ts"
                  rows={3}
                  required
                />
                {sttUrl && (
                  <Suspense fallback={null}>
                    <VoiceInputButton key={`${dictationContext}:prompt`} recoveryKey={`${dictationContext}:prompt`} recoveryLabel="prompt" onPendingChange={setPromptDictationPending} onRecoveryResolved={() => promptRef.current?.focus()} inputId="launch-description" corpusOwner={{ draftId: dictationId, field: 'prompt' }} onTranscript={receivePrompt} shortcutBinding={sttShortcutBinding} />
                  </Suspense>
                )}
              </div>
            </div>
            <div className="launch-cwd-field">
              <div className="cwd-label-row">
                <label htmlFor="launch-task-cwd">Working directory</label>
                <div className="cwd-label-actions">
                  <button
                    type="button"
                    className="link-button cwd-clipboard-button"
                    onClick={handlePasteCwdFromClipboard}
                    title="Fill working directory from a copied absolute path"
                    aria-label="Use clipboard path"
                  >
                    Use clipboard path
                  </button>
                  {cwd.trim() !== serverCwdTarget && (
                    <button
                      type="button"
                      className="link-button cwd-server-button"
                      onClick={useServerCwd}
                      title={
                        serverCwdProtected
                          ? `Server cwd is a protected worktree (${serverCwd}). Click to use main checkout: ${serverCwdTarget}`
                          : `Use server cwd: ${serverCwdTarget}`
                      }
                    >
                      {serverCwdProtected
                        ? `Use main checkout (${serverCwdTarget})`
                        : `Use server cwd (${serverCwdTarget})`}
                    </button>
                  )}
                </div>
              </div>
              <div className="combo-input">
                <input
                  id="launch-task-cwd"
                  ref={cwdRef}
                  type="text"
                  value={cwd}
                  onChange={(e) => {
                    setCwd(e.target.value);
                    setShowDropdown(true);
                    setHighlightIdx(-1);
                  }}
                  onFocus={() => {
                    if (suggestions.length > 0) setShowDropdown(true);
                  }}
                  onBlur={() => {
                    // Delay to allow click on dropdown item
                    setTimeout(() => setShowDropdown(false), 150);
                  }}
                  onKeyDown={handleCwdKeyDown}
                  placeholder="/home/user/my-project"
                  required
                  autoComplete="off"
                />
                {showDropdown && suggestions.length > 0 && (
                  <ul ref={dropdownRef} className="combo-dropdown" role="listbox">
                    {suggestions.map((suggestion, i) => (
                      <li
                        key={suggestion.path}
                        role="option"
                        aria-selected={i === highlightIdx}
                        className={i === highlightIdx ? 'highlighted' : ''}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          selectSuggestion(suggestion.path);
                        }}
                      >
                        {suggestion.path}
                        {suggestion.projectName && (
                          <span className="combo-dropdown-project">{suggestion.projectName}</span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              {serverCwd && (cwd.trim() === serverCwd || cwd.trim() === serverCwdTarget) && (
                <span className="cwd-server-hint" role="note">
                  This is Kookr&apos;s own runtime checkout — agents launched here work on Kookr itself.
                </span>
              )}
            </div>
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
            {agentType === 'claude-code' && (
              <LaunchClaudeAccountPicker value={claudeAccount} onChange={setClaudeAccount} />
            )}
            {showGrokAuthBanner && grokAuth?.message && (
              <GrokAuthPreflightBanner message={grokAuth.message} />
            )}
            {quotaWarning && (
              <LaunchQuotaBanner message={quotaWarning.message} />
            )}
            {activeDuplicate && (
              <LaunchDuplicateBanner
                taskName={activeDuplicate.taskName ?? undefined}
                onOpenExisting={() => openExistingTask(activeDuplicate)}
                onLaunchAnyway={() => submitLaunch(true)}
              />
            )}
            {showBusyDirectoryBanner && (
              <LaunchBusyDirectoryBanner
                tasks={busyDirectoryTasks}
                onOpenExisting={() => openExistingTask(busyDirectoryTasks[0])}
                onLaunchAnyway={() => submitLaunch(false)}
                launchAnywayDisabled={!canSubmitLaunch}
              />
            )}
            <label>
              Completion criteria (optional)
              <div className="input-with-voice">
                <input
                  type="text"
                  ref={criteriaRef}
                  value={criteria}
                  onChange={(e) => setCriteria(e.target.value)}
                  placeholder="e.g. Tests pass and PR created"
                />
                {sttUrl && (
                  <Suspense fallback={null}>
                    <VoiceInputButton key={`${dictationContext}:criteria`} recoveryKey={`${dictationContext}:criteria`} recoveryLabel="criteria" onPendingChange={setCriteriaDictationPending} onRecoveryResolved={() => criteriaRef.current?.focus()} inputId="launch-criteria" corpusOwner={{ draftId: dictationId, field: 'criteria' }} onTranscript={receiveCriteria} shortcutBinding={sttShortcutBinding} />
                  </Suspense>
                )}
              </div>
            </label>
            <div className="dialog-actions">
              <button type="button" className="btn-secondary" onClick={() => { track({ type: 'launch_dialog_closed', submitted: false, dwellMs: Date.now() - openedAtRef.current }); onClose(); }}>
                Cancel
              </button>
              <button
                type="button"
                className="btn-secondary launch-copy-spawn"
                onClick={handleCopySpawn}
                disabled={!canCopySpawn}
                title={relaunchParentTaskId
                  ? 'Copy is unavailable for relaunches because kookr spawn cannot preserve attended relaunch lineage'
                  : 'Copy the equivalent kookr spawn command to run this launch from your shell'}
              >
                {spawnCopied ? 'Copied' : 'Copy kookr spawn'}
              </button>
              <button
                type="submit"
                className="btn-primary"
                disabled={!canSubmitLaunch || Boolean(activeDuplicate)}
                aria-describedby={[
                  noAgentCliDetected ? CLI_INSTALL_BANNER_ID : null,
                  showGrokAuthBanner ? GROK_AUTH_BANNER_ID : null,
                  quotaWarning ? LAUNCH_QUOTA_BANNER_ID : null,
                  activeDuplicate ? LAUNCH_DUPLICATE_BANNER_ID : null,
                  showBusyDirectoryBanner ? LAUNCH_BUSY_DIRECTORY_BANNER_ID : null,
                ].filter(Boolean).join(' ') || undefined}
              >
                {submitting ? 'Launching...' : 'Launch'}
              </button>
            </div>
          </form>
        ) : (
          <PlaybookBrowser
            send={send}
            onClose={onClose}
            grokAuth={grokAuth}
            cwd={getTaskTargetCwd()}
            {...(projectContext
              ? {
                  playbookSourceCwd: getPlaybookSourceCwd(),
                  taskTargetCwd: getTaskTargetCwd(),
                  onTaskTargetCwdChange: setCwd,
                }
              : {})}
            relaunchPlaybookId={relaunchPlaybookId}
            relaunchParameterValues={relaunchParameterValues}
            relaunchPlaybookSource={relaunchPlaybookSource}
            relaunchParentTaskId={relaunchParentTaskId}
            projectContext={projectContext}
            onRequestEditCwd={() => {
              setTab('manual');
              // Defer focus past the React commit that mounts the manual
              // form's <input ref={cwdRef}>. Without the deferral, the focus
              // call runs while the playbooks tab is still mounted, the
              // input does not yet exist, and cwdRef.current is null.
              setTimeout(() => cwdRef.current?.focus(), 0);
            }}
          />
        )}
      </div>
    </div>
  );
}
