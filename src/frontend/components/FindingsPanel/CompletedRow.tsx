import React, { useEffect, useId, useRef, useState } from 'react';
import type { AgentState, ClientMessage, TaskCompletionFeedback } from '../../../shared/protocol.js';
import { copyText } from '../../clipboard.js';
import { track } from '../../telemetry.js';
import { useSpeakAgent } from '../../hooks/useSpeakAgent.js';
import { MY_PROMPT_DOWN_REASON_LABEL } from '../CompleteDialogFooter.js';
import {
  finishedOutcomeLabel,
  formatDuration,
  formatTokenUsage,
  formatCompactDateTime,
  formatRelativeTimeAgo,
} from '../../presentation.js';
import { useKookrStore } from '../../store/useStore.js';
import type { SchedulePrefill } from '../SchedulesDialog.js';
import { Tooltip, formatTooltipPreview } from '../Tooltip.js';
import { CoordinatorTaskChipView, coordinatorChipForTask } from '../CoordinatorSurfaces.js';
import { ChildRollupPill } from '../RelatedTasksSection.js';
import { agentProjectLabel, agentProjectColor, type QueueDeleteTaskHandler } from './shared.js';
import { RailRowSelectionTarget } from './RailRowSelectionTarget.js';
import { AgentProviderMark } from './AgentProviderMark.js';
import { PriorityBadge } from './PriorityBadge.js';
import { FindingPrChip } from './FindingPrChip.js';
import { SchedulePlaybookButton } from './SchedulePlaybookButton.js';
import { RalphLoopBadge } from './RalphLoopBadge.js';
import { ChainBadge, ChainStopButton } from './ChainBadge.js';
import {
  MoreHorizontalIcon,
  ThumbDownIcon,
  ThumbUpIcon,
} from './SignalCard.js';

function ratingCopy(feedback: TaskCompletionFeedback): { title: string; icon: React.ReactElement } {
  const icon = feedback.rating === 'up' ? <ThumbUpIcon /> : <ThumbDownIcon />;
  const ratingWord = feedback.rating === 'up' ? 'Rated good' : 'Rated bad';
  const downReasonLabel =
    feedback.downReason === 'agent_behavior'
      ? 'Agent behavior'
      : feedback.downReason === 'my_prompt'
        ? 'My prompt was unclear'
        : undefined;
  const ratingNoteParts = [feedback.note, downReasonLabel].filter(
    (part): part is string => typeof part === 'string' && part.length > 0,
  );
  const title =
    ratingNoteParts.length > 0 ? `${ratingWord}: ${ratingNoteParts.join(' — ')}` : ratingWord;
  return { icon, title };
}

function nextFeedback(
  current: TaskCompletionFeedback | undefined,
  rating: 'up' | 'down',
): TaskCompletionFeedback {
  const next: TaskCompletionFeedback = { rating };
  if (current?.note) next.note = current.note;
  if (rating === 'down' && current?.downReason) next.downReason = current.downReason;
  return next;
}

function sameFeedback(
  a: TaskCompletionFeedback | undefined,
  b: TaskCompletionFeedback | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.rating === b.rating
    && (a.note ?? '') === (b.note ?? '')
    && a.downReason === b.downReason;
}

function CompletedRowRatingControl({
  taskId,
  persisted,
  send,
}: {
  taskId: string;
  persisted: TaskCompletionFeedback | undefined;
  send: (msg: ClientMessage) => boolean | void;
}): React.JSX.Element {
  const [local, setLocal] = useState<TaskCompletionFeedback | undefined>(undefined);
  const [editorOpen, setEditorOpen] = useState(persisted === undefined);
  const wrapRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLButtonElement>(null);
  const firstThumbRef = useRef<HTMLButtonElement>(null);
  const moveFocusIntoEditor = useRef(false);
  const sentRef = useRef<TaskCompletionFeedback | undefined>(persisted);
  const feedback = local ?? persisted;
  const feedbackRef = useRef(feedback);
  feedbackRef.current = feedback;

  // Drop the optimistic copy only when the snapshot matches both the local
  // draft AND the last successful send (server ack). Equality with a stale
  // persisted rating is not confirmation.
  useEffect(() => {
    if (local && sameFeedback(local, persisted) && sameFeedback(sentRef.current, persisted)) {
      setLocal(undefined);
    }
  }, [persisted, local]);
  // Unrated rows keep thumbs visible (there is no pill to reopen). Rated rows
  // keep the pill mounted and expand the editor beside it.
  const showEditor = editorOpen || feedback === undefined;

  function persist(next: TaskCompletionFeedback): boolean {
    if (sameFeedback(sentRef.current, next)) return true;
    const accepted = send({ type: 'setTaskFeedback', taskId, feedback: next });
    if (accepted === false) return false;
    sentRef.current = next;
    return true;
  }
  const persistRef = useRef(persist);
  persistRef.current = persist;

  // Keyboard collapse unmounts the row without a mousedown-outside. Persist
  // a thumbs-down draft so it is not discarded with the DOM.
  useEffect(() => {
    return () => {
      const draft = feedbackRef.current;
      if (draft?.rating === 'down') persistRef.current(draft);
    };
  }, []);

  function closeEditor(opts: { persistDraft?: boolean } = {}) {
    const persistDraft = opts.persistDraft !== false;
    const draft = feedbackRef.current;
    // Thumbs-down stays a local draft until the editor commits so my_prompt
    // can ride on the first setTaskFeedback (down amends auto-spawn reflect).
    if (persistDraft && draft?.rating === 'down' && !persist(draft)) return;
    setEditorOpen(false);
    queueMicrotask(() => pillRef.current?.focus());
  }

  useEffect(() => {
    // Unrated editors have no overlay to dismiss — skip outside-click / Escape
    // until a draft rating exists.
    if (!editorOpen || feedback === undefined) return;
    function onDoc(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        closeEditor();
      }
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeEditor();
      }
    }
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [editorOpen, feedback]);

  useEffect(() => {
    if (!showEditor || !moveFocusIntoEditor.current) return;
    moveFocusIntoEditor.current = false;
    firstThumbRef.current?.focus();
  }, [showEditor]);

  function submit(next: TaskCompletionFeedback, opts: { persistNow?: boolean } = {}) {
    // Unlike the complete dialog, late rating cannot clear — setTaskFeedback
    // always requires a rating. Clicking the active thumb is a no-op.
    if (sameFeedback(feedback, next)) return;
    const persistNow = opts.persistNow ?? next.rating === 'up';
    if (persistNow && !persist(next)) return;
    setLocal(next);
    feedbackRef.current = next;
    if (next.rating === 'up') closeEditor({ persistDraft: false });
  }

  const pill = feedback ? ratingCopy(feedback) : null;
  const pillLabel = pill ? `${pill.title}. Change rating.` : '';

  return (
    <div
      className="completed-row-rating-wrap"
      ref={wrapRef}
      onClick={(e) => e.stopPropagation()}
      onBlur={(e) => {
        const next = e.relatedTarget;
        // Label clicks blur with relatedTarget null before focusing the
        // checkbox; that must not commit a bare thumbs-down.
        if (!(next instanceof Node)) return;
        if (wrapRef.current?.contains(next)) return;
        const draft = feedbackRef.current;
        if (draft?.rating === 'down') persist(draft);
      }}
    >
      {pill && feedback && (
        <button
          ref={pillRef}
          type="button"
          className={`completed-row-rating completed-row-rating--${feedback.rating}`}
          title={pillLabel}
          aria-label={pillLabel}
          aria-expanded={showEditor}
          data-testid="completed-row-rating"
          data-rating={feedback.rating}
          onClick={() => {
            if (showEditor) {
              closeEditor();
              return;
            }
            moveFocusIntoEditor.current = true;
            setEditorOpen(true);
          }}
        >
          {pill.icon}
        </button>
      )}
      {showEditor && (
        <div
          className="completed-row-rating-editor"
          role="group"
          aria-label={feedback ? 'Change task rating' : 'Rate this task'}
          data-testid="completed-row-rate-editor"
        >
          <button
            ref={firstThumbRef}
            type="button"
            className={`btn-thumb ${feedback?.rating === 'up' ? 'btn-thumb-active' : ''}`}
            onClick={() => submit(nextFeedback(feedback, 'up'))}
            aria-pressed={feedback?.rating === 'up'}
            aria-label="Thumbs up"
          >
            <ThumbUpIcon />
          </button>
          <button
            type="button"
            className={`btn-thumb ${feedback?.rating === 'down' ? 'btn-thumb-active' : ''}`}
            onClick={() => submit(nextFeedback(feedback, 'down'))}
            aria-pressed={feedback?.rating === 'down'}
            aria-label="Thumbs down"
          >
            <ThumbDownIcon />
          </button>
          {feedback?.rating === 'down' && (
            <label className="complete-feedback-checkbox">
              <input
                type="checkbox"
                checked={feedback.downReason === 'my_prompt'}
                onChange={(e) => {
                  const next: TaskCompletionFeedback = { rating: 'down' };
                  if (feedback.note) next.note = feedback.note;
                  if (e.target.checked) next.downReason = 'my_prompt';
                  submit(next, { persistNow: true });
                }}
              />
              <span>{MY_PROMPT_DOWN_REASON_LABEL}</span>
            </label>
          )}
        </div>
      )}
    </div>
  );
}

function statusPillToneClass(
  rowVariant: 'cancelled' | 'terminated' | 'completed',
  isDeliveredThenHung: boolean,
): string {
  if (isDeliveredThenHung) return 'signal-pill--amber';
  if (rowVariant === 'terminated') return 'signal-pill--red';
  if (rowVariant === 'cancelled') return 'signal-pill--neutral';
  return 'signal-pill--green';
}

export function CompletedRow({ agent, selected, send, pendingDeletion, onQueueDeleteTask, onSchedulePlaybook }: {
  agent: AgentState;
  selected: boolean;
  send: (msg: ClientMessage) => void;
  pendingDeletion: boolean;
  onQueueDeleteTask?: QueueDeleteTaskHandler;
  onSchedulePlaybook?: (prefill: SchedulePrefill) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [copiedId, setCopiedId] = useState(false);
  const menuWrapRef = useRef<HTMLDivElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  const projectLabelText = agentProjectLabel(agent);
  const colorIdx = projectLabelText ? agentProjectColor(agent) : -1;
  const isCancelled = agent.taskStatus === 'cancelled';
  const isTerminated = agent.taskStatus === 'terminated';
  // A reaped task that had already delivered a merged PR before it hung (issue
  // #1559) — surfaced distinctly from a plain `terminated` so a successful
  // delivery isn't read as failure.
  const isDeliveredThenHung = isTerminated && agent.reapOutcome === 'delivered_then_hung';
  const coordinatorChip = coordinatorChipForTask(useKookrStore((s) => s.coordinator), agent.taskId);
  // Archive-only rows are not in the live task store. Reopen/Delete would 404
  // after prune, so they stay on live snapshot rows.
  const isLiveTask = useKookrStore((s) => Boolean(agent.taskId && s.agents.some((live) => live.taskId === agent.taskId)));
  const ttsAvailable = useKookrStore((s) => Boolean(s.ttsUrl));
  const speakAgent = useSpeakAgent({
    agentId: agent.agentId,
    anomalyType: agent.anomaly?.type ?? null,
    ttsAvailable,
    endpoint: agent.taskId ? `/api/tasks/${encodeURIComponent(agent.taskId)}/speak-summary` : null,
  });

  useEffect(() => {
    if (!menuOpen) return;
    function onDocMouseDown(e: MouseEvent) {
      if (menuWrapRef.current && !menuWrapRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    }
    function onDocKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setMenuOpen(false);
        queueMicrotask(() => menuTriggerRef.current?.focus());
      }
    }
    document.addEventListener('mousedown', onDocMouseDown);
    document.addEventListener('keydown', onDocKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown);
      document.removeEventListener('keydown', onDocKeyDown);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (!copiedId) return;
    const id = setTimeout(() => setCopiedId(false), 1200);
    return () => clearTimeout(id);
  }, [copiedId]);

  const rowVariant = isCancelled ? 'cancelled' : isTerminated ? 'terminated' : 'completed';
  const deliveredThenHungClass = isDeliveredThenHung ? ' delivered-then-hung' : '';
  const terminalLabel = finishedOutcomeLabel(agent);
  const finishedAt = formatCompactDateTime(agent.finishedAt);
  const finishedAgo = formatRelativeTimeAgo(agent.finishedAt);
  const finishedTitle = finishedAt
    ? `${terminalLabel} ${finishedAt}${finishedAgo ? ` (${finishedAgo})` : ''}`
    : terminalLabel;

  // Completion rating (issues #3097 / #3330). Live completed rows can set or
  // change it here via setTaskFeedback; cancelled/terminated and archive-only
  // rows stay display-only when a rating already exists.
  const feedback = agent.completionFeedback;
  const canRate = Boolean(
    agent.taskId
    && isLiveTask
    && !pendingDeletion
    && agent.taskStatus === 'completed',
  );

  const taskGithub = useKookrStore((s) => (
    agent.taskId ? s.githubState[agent.taskId] : undefined
  ));

  const title = agent.taskName ?? agent.agentId;
  const metaText = [
    formatTokenUsage(agent.tokenUsage),
    formatDuration(agent.startedAt, agent.finishedAt),
  ].filter(Boolean).join(' · ');

  const hasOverflowActions = Boolean(
    agent.taskId
    || (ttsAvailable && (agent.taskId || agent.anomaly)),
  );

  function selectCompletedAgent() {
    if (pendingDeletion) return;
    track({ type: 'agent_clicked', agentId: agent.agentId, source: 'completed_row', anomalyType: null });
    useKookrStore.getState().selectAgent(agent.agentId, agent.taskId);
  }

  async function handleCopyId() {
    if (!agent.taskId) return;
    try {
      await copyText(agent.taskId);
      setCopiedId(true);
    } catch {
      setCopiedId(false);
    }
    setMenuOpen(false);
  }

  function handleSpeak() {
    useKookrStore.getState().selectAgent(agent.agentId, agent.taskId);
    track({ type: 'shortcut_used', key: 'click', action: 'speak_agent', context: 'task_card' });
    if (speakAgent.state.status === 'suppressed') {
      speakAgent.stop();
    } else {
      speakAgent.speak();
    }
    setMenuOpen(false);
  }

  const displayPill = feedback ? ratingCopy(feedback) : null;
  const hasFooterExtras = Boolean(agent.ralphLoop || agent.chain || coordinatorChip);

  return (
    <Tooltip text={formatTooltipPreview(agent.description)}>
      <div
        className={`completed-row signal-card-container${selected ? ' selected' : ''} ${rowVariant}${deliveredThenHungClass}${pendingDeletion ? ' pending-deletion' : ''}`}
        onClick={selectCompletedAgent}
      >
        <RailRowSelectionTarget
          label={title}
          selected={selected}
          disabled={pendingDeletion}
          onActivate={selectCompletedAgent}
        />

        {/* Slot 1: Readable 2-line title + max 2 visible verbs (Reopen, Schedule) + overflow menu */}
        <div className="signal-card__slot-title completed-row-top">
          <div className="signal-card__title-group">
            <AgentProviderMark agent={agent} state={rowVariant} />
            <span className="completed-row-name signal-card__title" title={title}>
              {title}
            </span>
          </div>

          <div
            className="signal-card__actions"
            ref={menuWrapRef}
            onClick={(e) => e.stopPropagation()}
          >
            {agent.taskId && isLiveTask && (
              <button
                type="button"
                className="signal-card__action-btn"
                title="Resume this task where it left off (continues the prior conversation when recoverable)"
                disabled={pendingDeletion}
                onClick={() => send({ type: 'reopenTask', taskId: agent.taskId! })}
              >
                Reopen
              </button>
            )}
            <SchedulePlaybookButton agent={agent} onSchedule={onSchedulePlaybook} />
            {hasOverflowActions && (
              <>
                <button
                  ref={menuTriggerRef}
                  type="button"
                  className="signal-card__overflow-btn"
                  aria-label={`More actions for ${title}`}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  aria-controls={menuOpen ? menuId : undefined}
                  data-testid="completed-row-overflow-trigger"
                  disabled={pendingDeletion}
                  onClick={() => setMenuOpen((prev) => !prev)}
                >
                  <MoreHorizontalIcon />
                </button>
                {menuOpen && (
                  <div
                    id={menuId}
                    role="menu"
                    className="signal-card__menu"
                    aria-label={`Actions for ${title}`}
                  >
                    {agent.taskId && (
                      <button
                        type="button"
                        role="menuitem"
                        className="signal-card__menu-item"
                        aria-label={`Copy task ID ${agent.taskId}`}
                        onClick={() => { void handleCopyId(); }}
                      >
                        <span>{copiedId ? 'Copied ID' : `Copy ID ${agent.taskId.slice(0, 8)}`}</span>
                      </button>
                    )}
                    {ttsAvailable && (agent.taskId || agent.anomaly) && (
                      <button
                        type="button"
                        role="menuitem"
                        className="signal-card__menu-item"
                        aria-label={`Speak task summary for ${title}`}
                        onClick={handleSpeak}
                      >
                        <span>
                          {speakAgent.state.status === 'playing' || speakAgent.state.status === 'generating'
                            ? 'Stop summary'
                            : 'Speak summary'}
                        </span>
                      </button>
                    )}
                    {agent.taskId && isLiveTask && (
                      <button
                        type="button"
                        role="menuitem"
                        className="signal-card__menu-item signal-card__menu-item--danger"
                        disabled={pendingDeletion}
                        aria-label={`Delete ${title}`}
                        onClick={() => {
                          setMenuOpen(false);
                          onQueueDeleteTask?.({
                            taskId: agent.taskId!,
                            label: title,
                          });
                        }}
                      >
                        <span>Delete</span>
                      </button>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        {/* Slot 2: Semantic status pills + rating control (SVG icons, zero OS emojis) */}
        <div className="signal-card__slot-badges">
          <span
            className={`completed-row-finished signal-pill ${statusPillToneClass(rowVariant, isDeliveredThenHung)}`}
            title={finishedTitle}
            aria-label={finishedTitle}
          >
            <span className="completed-row-status-label">{terminalLabel}</span>
            {finishedAt && <time dateTime={agent.finishedAt}>{finishedAt}</time>}
          </span>
          <PriorityBadge agent={agent} />
          <ChildRollupPill agent={agent} />
          {/* A delivered task usually lands here, so this is where "in staging",
              "on main" or "reverted" shows (issue #3915). */}
          <FindingPrChip prs={taskGithub?.prs} onSelect={selectCompletedAgent} />
          {canRate && agent.taskId && (
            <CompletedRowRatingControl
              taskId={agent.taskId}
              persisted={feedback}
              send={send}
            />
          )}
          {!canRate && displayPill && feedback && (
            <span
              className={`completed-row-rating completed-row-rating--${feedback.rating}`}
              title={displayPill.title}
              aria-label={displayPill.title}
              data-testid="completed-row-rating"
              data-rating={feedback.rating}
            >
              {displayPill.icon}
            </span>
          )}
          {pendingDeletion && (
            <span className="completed-row-pending-delete signal-pill signal-pill--amber">deleting soon</span>
          )}
        </div>

        {/* Slot 3: Project left, tabular-nums tokens/duration right */}
        <div className="signal-card__slot-meta">
          {projectLabelText ? (
            <span className={`project-badge color-${colorIdx} signal-card__project`} title={agent.cwd}>
              {projectLabelText}
            </span>
          ) : (
            <span className="signal-card__project" />
          )}
          {metaText && (
            <span className="completed-row-meta signal-card__meta">
              {metaText}
            </span>
          )}
        </div>

        {hasFooterExtras && (
          <div className="signal-card__extra">
            {agent.ralphLoop && <RalphLoopBadge agent={agent} />}
            <ChainBadge agent={agent} />
            {/* A completed iteration held between iterations is still the chain's
                live tip; this is where the operator stops it (RFC rfc-playbook-chains). */}
            <ChainStopButton agent={agent} />
            <CoordinatorTaskChipView chip={coordinatorChip} agent={agent} send={send} />
          </div>
        )}
      </div>
    </Tooltip>
  );
}
