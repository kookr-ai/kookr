import React, { useState, useRef, useEffect, useMemo, useReducer, Suspense } from 'react';
import { lazyWithReload } from '../lazy-with-reload.js';
import {
  buildAgentSelectionOptions,
  shouldDisableLaunchForGrokAuth,
  shouldShowGrokAuthBanner,
  type ClientMessage,
  type AgentSelection,
} from '../../shared/protocol.js';
import { useKookrStore } from '../store/useStore.js';
import { useShallow } from 'zustand/react/shallow';
import { RecentPaths } from '../store/recent-paths.js';
import { loadLastAgentType, saveLastAgentType } from '../store/last-agent-type.js';
import { saveLastLaunchPins } from '../store/last-launch-pins.js';

import { AgentTypeSelector, type AgentTypeSelectorValue } from './AgentTypeSelector.js';
import { LaunchEffortModelPickers } from './LaunchEffortModelPickers.js';
import {
  effortOptionsForSelection,
  modelOptionsForSelection,
  optionalLaunchPins,
  restoreLastLaunchPins,
  sanitizeLaunchPins,
} from './launch-effort-model.js';
import { LAUNCH_DUPLICATE_BANNER_ID, LaunchDuplicateBanner } from './LaunchDuplicateBanner.js';
import type { ShortcutBinding } from '../../shared/contracts/shortcut-bindings.js';
import { getCompactTasks } from '../api/index.js';
import { findActiveLaunchDuplicate, withLaunchTaskCwds } from '../../shared/launch-duplicate.js';
import { useLaunchTaskCwds } from '../hooks/useLaunchTaskCwds.js';
import { useGrokAuthStatus } from '../hooks/useGrokAuthStatus.js';
import { useRecentPrompts } from '../hooks/useRecentPrompts.js';
import { GROK_AUTH_BANNER_ID, GrokAuthPreflightBanner } from './GrokAuthPreflightBanner.js';
import { CLI_INSTALL_BANNER_ID, CliInstallGuidanceBanner } from './CliInstallGuidanceBanner.js';
import { LAUNCH_QUOTA_BANNER_ID, LaunchQuotaBanner } from './LaunchQuotaBanner.js';
import { useLaunchQuotaWarning } from '../hooks/useLaunchQuotaWarning.js';
import { RecentPromptsPicker } from './RecentPromptsPicker.js';
import { track } from '../telemetry.js';
import { loadQuickLaunchDictationId, renewQuickLaunchDictationId, loadQuickDictationDraft, saveQuickDictationDraft, clearQuickDictationDraft } from '../store/quick-launch-dictation-id.js';
import { hasPendingDictation, listDictationRecoveries } from '../store/dictation-recovery.js';
import { OtherContextDictationRecovery } from './OtherContextDictationRecovery.js';
import { retainDictation, submitDictationDraft, acknowledgeDictationLaunch, dictationLaunchConfirmed, resumeDictationCorpusRetries, type DictationDelivery } from '../store/dictation-corpus.js';
import { DictationCorpusStatus } from './DictationCorpusStatus.js';
import { appendDictation } from '../append-dictation.js';
import { looksLikeAbsoluteClipboardPath, readClipboardText } from '../clipboard.js';

const VoiceInputButton = lazyWithReload(() => import('./VoiceInputButton.js').then(m => ({ default: m.VoiceInputButton })));

const recentPaths = new RecentPaths();

interface Props {
  send: (msg: ClientMessage) => boolean;
  onClose: () => void;
  sttShortcutBinding?: ShortcutBinding;
}

export function QuickLaunch({ send, onClose, sttShortcutBinding }: Props) {
  const [dictationId] = useState(() => {
    const id = loadQuickLaunchDictationId();
    const draft = loadQuickDictationDraft(id);
    if (draft?.submissionId && dictationLaunchConfirmed(draft.submissionId)) { clearQuickDictationDraft(id); return renewQuickLaunchDictationId(); }
    return id;
  });
  const [initialDictationDraft] = useState(() => loadQuickDictationDraft(dictationId));
  const [, refreshRecoveries] = useReducer((revision: number) => revision + 1, 0);
  const [capturePending, setCapturePending] = useState(false);
  const dictationOwnerPrefix = `quick:${dictationId}:`;
  const dictationPending = capturePending || hasPendingDictation(dictationOwnerPrefix);
  const [prompt, setPrompt] = useState(initialDictationDraft?.prompt ?? '');
  const [cwd, setCwd] = useState(initialDictationDraft?.cwd ?? '');
  const inputRef = useRef<HTMLInputElement>(null);
  const preserveFailedDraftRef = useRef(Boolean(initialDictationDraft));
  const submittedCorpusRef = useRef<string | undefined>(undefined);
  const hasManualAgentChoiceRef = useRef(false);
  const hasManualCwdRef = useRef(false);
  const submitAttemptRef = useRef(0);
  const { selectedAgentId, serverCwd, sttUrl, activeSTTInputId, agents, availableAgentTypes, defaultAgentType, roundRobinIndex } = useKookrStore(useShallow((state) => ({ selectedAgentId: state.selectedAgentId, serverCwd: state.serverCwd, sttUrl: state.sttUrl, activeSTTInputId: state.activeSTTInputId, agents: state.agents, availableAgentTypes: state.availableAgentTypes, defaultAgentType: state.defaultAgentType, roundRobinIndex: state.roundRobinIndex })));
  const dictationOwner = `${dictationOwnerPrefix}${selectedAgentId}:${cwd}`;
  const hiddenRecoveries = listDictationRecoveries(dictationOwnerPrefix).filter(entry => entry.owner !== dictationOwner);
  // Same preflight the Launch dialog uses: it advertises whether a grok-build
  // launch would be refused and refreshes the rotation cursor on mount, so the
  // round-robin preview here stays honest (skips Grok when unusable) and does
  // not drift after a launch — parity with LaunchTaskDialog / PlaybookBrowser.
  const grokAuth = useGrokAuthStatus();
  const launchCwds = useLaunchTaskCwds();
  // Same recall list the Launch dialog Manual tab uses. Fetch once the working
  // directory has resolved (the hook captures cwd at that moment and will not
  // refetch on later edits). Fail closed to [] so the picker hides. Selecting a
  // row fills the prompt only — no submit, and cwd / agent / effort / model pins
  // stay as the operator set them.
  const recentPrompts = useRecentPrompts({ enabled: cwd.trim().length > 0, cwd });
  const duplicateCandidates = useMemo(
    () => withLaunchTaskCwds(agents, launchCwds),
    [agents, launchCwds],
  );
  const agentOptions = useMemo(
    () => buildAgentSelectionOptions(availableAgentTypes),
    [availableAgentTypes],
  );
  const availableAgentTypeIds = availableAgentTypes.map((entry) => entry.type);
  // Issue #3142: the server advertises zero installed CLIs. Show an additive,
  // non-blocking install nudge — the picker and Launch stay enabled since a
  // provider may exist but be undetected.
  const noAgentCliDetected = availableAgentTypes.length === 0;
  // Agent default chain (RFC F6, parity with LaunchTaskDialog): selected
  // agent type (effect) → last-used → server default → 'claude-code'.
  // Initializer covers the no-selected-agent path; the effect re-applies that
  // chain only until the operator makes an explicit picker choice.
  const [agentType, setAgentType] = useState<AgentSelection>(() => {
    const store = useKookrStore.getState();
    const options = buildAgentSelectionOptions(store.availableAgentTypes);
    const lastUsed = loadLastAgentType();
    if (lastUsed && options.some((opt) => opt.type === lastUsed)) return lastUsed;
    return store.defaultAgentType ?? 'claude-code';
  });
  const agentTypeLabelRef = useRef(
    agentOptions.find((option) => option.type === agentType)?.label ?? agentType,
  );
  const [initialPins] = useState(() => restoreLastLaunchPins(agentType));
  const [effort, setEffort] = useState(initialPins.effort);
  const [model, setModel] = useState(initialPins.model);
  const [agentFallbackNotice, setAgentFallbackNotice] = useState<string | null>(null);
  const selectedAgentType = agents.find((agent) => agent.agentId === selectedAgentId)?.agentType;

  useEffect(() => {
    if (sttUrl && !submittedCorpusRef.current && (prompt || initialDictationDraft)) saveQuickDictationDraft(dictationId, { prompt, cwd });
  }, [prompt, cwd, dictationId, sttUrl, initialDictationDraft]);

  // Resolve CWD: selected agent's task CWD > most recent path > server CWD
  useEffect(() => {
    if (preserveFailedDraftRef.current || hasManualCwdRef.current) return;
    let active = true;

    async function resolveCwd() {
      if (selectedAgentId) {
        try {
          // Compact list: this resolver only needs each task's cwd + session
          // tmuxSession, so it never downloads the full prompt bodies.
          const tasks = await getCompactTasks<Array<{ cwd: string; sessions: Array<{ tmuxSession: string }> }>>();
          const task = tasks.find((t) =>
            t.sessions.some((s) => s.tmuxSession === selectedAgentId)
          );
          if (task && active && !preserveFailedDraftRef.current && !hasManualCwdRef.current) {
            setCwd(task.cwd);
            return;
          }
        } catch { /* ignore */ }
      }
      if (active && !preserveFailedDraftRef.current && !hasManualCwdRef.current) {
        setCwd(recentPaths.getAll()[0] ?? serverCwd);
      }
    }

    resolveCwd();
    return () => { active = false; };
  }, [selectedAgentId, serverCwd]);

  useEffect(() => {
    if (preserveFailedDraftRef.current) return;
    const isAvailable = (selection: AgentSelection) => (
      agentOptions.some((option) => option.type === selection)
    );

    // Live agent activity replaces the store's agents array, but that is not
    // permission to replace an explicit launch choice. The only exception is
    // when the server stops advertising the chosen runtime.
    if (hasManualAgentChoiceRef.current && isAvailable(agentType)) {
      agentTypeLabelRef.current = agentOptions.find(
        (option) => option.type === agentType,
      )?.label ?? agentType;
      return;
    }

    let resolved: AgentSelection | undefined;
    if (selectedAgentType && isAvailable(selectedAgentType)) {
      resolved = selectedAgentType;
    }
    // RFC F6: last-used preference beats the server default when no selected
    // agent pins a type. Skip last-used when it is not currently offered.
    const lastUsed = loadLastAgentType();
    if (!resolved && lastUsed && isAvailable(lastUsed)) {
      resolved = lastUsed;
    }
    if (!resolved && isAvailable(defaultAgentType)) {
      resolved = defaultAgentType;
    }
    resolved ??= agentOptions[0]?.type ?? 'claude-code';

    if (hasManualAgentChoiceRef.current && resolved !== agentType) {
      const unavailableLabel = agentTypeLabelRef.current;
      const fallbackLabel = agentOptions.find((option) => option.type === resolved)?.label ?? resolved;
      setAgentFallbackNotice(
        `${unavailableLabel} became unavailable. Using ${fallbackLabel} instead.`,
      );
    }
    agentTypeLabelRef.current = agentOptions.find(
      (option) => option.type === resolved,
    )?.label ?? resolved;
    setAgentType(resolved);
  }, [agentOptions, agentType, defaultAgentType, selectedAgentId, selectedAgentType]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Selected-task / last-used effects can change the agent without the
  // picker onChange. Model changes can also narrow the valid effort set.
  // Keep only the pin pair the current selection accepts.
  useEffect(() => {
    const nextPins = sanitizeLaunchPins(agentType, effort, model);
    if (nextPins.effort !== effort) setEffort(nextPins.effort);
    if (nextPins.model !== model) setModel(nextPins.model);
  }, [agentType, effort, model]);

  const activeDuplicate = useMemo(
    () => findActiveLaunchDuplicate(duplicateCandidates, { prompt, cwd, agentType }),
    [duplicateCandidates, prompt, cwd, agentType],
  );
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
  ) && Boolean(grokAuth?.message);
  // Same non-blocking Claude-plan warning Launch and Playbook already show.
  // Pass the Grok-usable bit so round-robin skips an unusable Grok pick
  // before deciding whether this launch would consume Claude quota.
  const quotaWarning = useLaunchQuotaWarning(
    agentType,
    grokAuth ? !grokAuth.launchWouldRefuse : undefined,
  );

  function receivePrompt(text: string, delivery: DictationDelivery) {
    retainDictation({ draftId: dictationId, field: 'prompt', context: dictationOwner }, inputRef.current?.value ?? prompt, text, delivery);
    setPrompt(current => appendDictation(current, text));
    resumeDictationCorpusRetries();
  }

  function submitLaunch(keepAsDuplicate: boolean) {
    const trimmed = prompt.trim();
    if (!trimmed || !cwd || grokAuthBlocksLaunch || dictationPending || hasPendingDictation(dictationOwnerPrefix)) return;
    if (!keepAsDuplicate && findActiveLaunchDuplicate(duplicateCandidates, { prompt: trimmed, cwd, agentType })) {
      return;
    }
    submitAttemptRef.current += 1;
    const excerpt = trimmed.slice(0, 40) + (trimmed.length > 40 ? '…' : '');
    const corpusSubmissionId = submitDictationDraft(dictationId, [{ field: 'prompt', text: prompt }]);
    const sent = send({
      type: 'launch',
      ...(corpusSubmissionId ? { dictationSubmissionId: corpusSubmissionId } : {}),
      prompt: trimmed,
      cwd,
      agentType,
      ...optionalLaunchPins(effort, model),
      ...(keepAsDuplicate
        ? { disableDedup: true, metadataIntent: 'keep_as_duplicate' as const }
        : {}),
    });
    if (sent) {
      try {
        recentPaths.add(cwd);
      } catch {
        // Browser storage is best-effort; the launch was already dispatched.
      }
      if (corpusSubmissionId) {
        submittedCorpusRef.current = corpusSubmissionId;
        saveQuickDictationDraft(dictationId, { prompt, cwd, submissionId: corpusSubmissionId });
      } else { clearQuickDictationDraft(dictationId); renewQuickLaunchDictationId(); }
      saveLastAgentType(agentType);
      saveLastLaunchPins(effort, model);
      useKookrStore.getState().handleAlert('', `Launching task: ${excerpt}`, 'info');
      onClose();
    } else {
      if (corpusSubmissionId) acknowledgeDictationLaunch(corpusSubmissionId, undefined, 'Not connected');
      preserveFailedDraftRef.current = true;
      useKookrStore.getState().handleAlert(
        '',
        `Could not start task: not connected. ${excerpt}`,
        'error',
      );
    }
    resumeDictationCorpusRetries();
  }

  function handleSubmit() {
    submitLaunch(false);
  }

  async function handlePasteCwdFromClipboard() {
    // Keep focus inside the bar before awaiting permission: Safari can blur
    // the prompt without focusing the clicked button, which would close it.
    inputRef.current?.focus();
    const text = await readClipboardText();
    const trimmed = text?.trim() ?? '';
    if (!trimmed) {
      useKookrStore.getState().handleAlert('', 'Nothing to paste — the clipboard is empty or access was denied.', 'info');
      return;
    }
    // Match the dialog: a copied pwd may include a following shell prompt.
    const candidate = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? '';
    if (!looksLikeAbsoluteClipboardPath(candidate)) {
      useKookrStore.getState().handleAlert('', 'Clipboard is not a path — copy an absolute path (starts with / or ~/) and try again.', 'info');
      return;
    }
    hasManualCwdRef.current = true;
    setCwd(candidate);
  }

  function handleAgentTypeChange(next: AgentTypeSelectorValue) {
    if (!next) return;
    hasManualAgentChoiceRef.current = true;
    agentTypeLabelRef.current = agentOptions.find(
      (option) => option.type === next,
    )?.label ?? next;
    setAgentFallbackNotice(null);
    setAgentType(next);
  }

  function openExistingDuplicate() {
    if (!activeDuplicate?.agentId) return;
    useKookrStore.getState().selectAgent(
      activeDuplicate.agentId,
      activeDuplicate.taskId ?? activeDuplicate.id ?? null,
    );
    onClose();
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'Enter' && e.target === inputRef.current) {
      e.preventDefault();
      handleSubmit();
    }
    if (e.key === 'Escape') {
      e.stopPropagation();
      onClose();
    }
  }

  function handleBlur(e: React.FocusEvent) {
    // Don't close while STT is recording for this input — the mic button click causes blur
    if (activeSTTInputId === 'quick-launch') return;
    // Don't close if focus moved to a child element (e.g., mic button)
    if (e.currentTarget.contains(e.relatedTarget as Node)) return;
    // Safari: clicking an in-bar button does not focus it, so relatedTarget is
    // null. Close on the next turn so the click can land before unmount.
    const bar = e.currentTarget;
    const submitAttemptAtBlur = submitAttemptRef.current;
    window.setTimeout(() => {
      if (!bar.isConnected) return;
      if (submitAttemptRef.current !== submitAttemptAtBlur) return;
      if (bar.contains(document.activeElement)) return;
      onClose();
    }, 0);
  }

  return (
    <div className="quick-launch-bar" onBlur={handleBlur} onKeyDown={handleKeyDown}>
      <div className="quick-launch-row">
        <span className="quick-launch-cwd" title={cwd}>{cwd}</span>
        <button
          type="button"
          className="link-button cwd-clipboard-button"
          // Safari does not focus clicked buttons. Preserve in-bar focus until
          // mouse-up so blur-to-close cannot unmount this control before click.
          onMouseDown={(event) => event.preventDefault()}
          onClick={handlePasteCwdFromClipboard}
          title="Fill working directory from a copied absolute path"
          aria-label="Use clipboard path"
        >
          Use clipboard path
        </button>
        <AgentTypeSelector
          value={agentType}
          onChange={handleAgentTypeChange}
          options={agentOptions}
          label="Agent"
          compact
          roundRobinIndex={roundRobinIndex}
          grokAuthUsable={grokAuth ? !grokAuth.launchWouldRefuse : undefined}
        />
        {(effortOptionsForSelection(agentType, model).length > 0
          || modelOptionsForSelection(agentType).length > 0) && (
          <details className="quick-launch-pins">
            <summary>Pins</summary>
            <LaunchEffortModelPickers
              agentType={agentType}
              effort={effort}
              model={model}
              onEffortChange={setEffort}
              onModelChange={setModel}
              compact
            />
          </details>
        )}
      </div>
      <div className="quick-launch-draft input-with-voice">
        <input
          ref={inputRef}
          type="text"
          className="quick-launch-input"
          placeholder="Task prompt... (Enter to launch, Esc to cancel)"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          aria-describedby={[
            noAgentCliDetected ? CLI_INSTALL_BANNER_ID : null,
            showGrokAuthBanner ? GROK_AUTH_BANNER_ID : null,
            quotaWarning ? LAUNCH_QUOTA_BANNER_ID : null,
            activeDuplicate ? LAUNCH_DUPLICATE_BANNER_ID : null,
          ].filter(Boolean).join(' ') || undefined}
        />
        {sttUrl && (
          <Suspense fallback={null}>
            <VoiceInputButton key={dictationOwner} recoveryKey={dictationOwner} recoveryLabel="quick launch prompt" onPendingChange={setCapturePending} onRecoveryResolved={() => inputRef.current?.focus()} inputId="quick-launch" corpusOwner={{ draftId: dictationId, field: 'prompt' }} onTranscript={receivePrompt} shortcutBinding={sttShortcutBinding} />
          </Suspense>
        )}
      </div>
      <DictationCorpusStatus draftId={dictationId} />
      {hiddenRecoveries.map(recovery => (
        <OtherContextDictationRecovery key={recovery.id} recovery={recovery} onChange={refreshRecoveries} inputRef={inputRef} />
      ))}
      {dictationPending && <p className="voice-launch-pending" role="status">Finish dictation, then restore or discard incomplete text before launching.</p>}
      <RecentPromptsPicker
        entries={recentPrompts}
        currentCwd={cwd}
        onSelect={(recalled, meta) => {
          setPrompt(recalled);
          inputRef.current?.focus();
          track({ type: 'launch_prompt_recall_used', cwdMatch: meta.cwdMatch, rank: meta.rank });
        }}
      />
      <span
        className={agentFallbackNotice ? 'agent-type-select-hint' : 'sr-only'}
        role="status"
        aria-atomic="true"
      >
        {agentFallbackNotice ?? ''}
      </span>
      {noAgentCliDetected && <CliInstallGuidanceBanner />}
      {showGrokAuthBanner && grokAuth?.message && (
        <GrokAuthPreflightBanner message={grokAuth.message} />
      )}
      {quotaWarning && (
        <LaunchQuotaBanner message={quotaWarning.message} />
      )}
      {activeDuplicate && (
        <LaunchDuplicateBanner
          taskName={activeDuplicate.taskName ?? undefined}
          onOpenExisting={openExistingDuplicate}
          onLaunchAnyway={() => submitLaunch(true)}
          launchAnywayDisabled={grokAuthBlocksLaunch || dictationPending}
        />
      )}
    </div>
  );
}
