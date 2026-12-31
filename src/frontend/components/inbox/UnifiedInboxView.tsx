import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  generateUuidV7,
  type GuardedEvent,
  type GuardedEventSource,
} from '../../../shared/contracts/guarded-event.js';
import type { OperatorAskView } from '../../../shared/contracts/asks.js';
import type { LucyPermissionCardView } from '../../../shared/contracts/lucy-permission.js';
import type {
  AgentState,
  CircuitBreakerSnapshot,
  CoordinatorSnapshotState,
} from '../../../shared/protocol.js';
import { useGuardedEventsStore } from '../../store/guarded-events-store.js';
import type { NeedsYou } from '../../store/needs-you.js';
import type { PausedSchedulesStatus, TaskGitHub } from '../../store/store-types.js';
import type { TruthTier } from '../../design-system/truth-contract.js';
import { isEditableTarget } from '../../design-system/keyboard-chords.js';
import { computeWorstOfHealth } from '../TopBar.js';
import { AskCard } from '../../avatar/AskCard.js';
import type { AskAnswerChoice, AskSubmitState } from '../../store/operator-asks.js';
import { Badge, Button, Icon } from '../ui/index.js';
import {
  buildUnifiedInboxItems,
  computeReconciliationCounts,
  formatReconciliationLine,
  isSafeBatchItem,
  type LucyInboxNotice,
  type UnifiedInboxItem,
  type UnifiedInboxSeverity,
} from './inbox-model.js';

const DEFAULT_UNDO_MS = 10_000;
const DEFAULT_GUARDED_HOLD_MS = 5_000;
const DEFAULT_SNOOZE_MS = 30 * 60_000;

export interface GuardedActionRequest {
  /** Caller-supplied uniqueness key preventing duplicate side effects. */
  idempotencyKey?: string;
  source: GuardedEventSource;
  summary: string;
  actor?: string;
  details?: Readonly<Record<string, string | number | boolean | null>>;
  /**
   * Callback executed after the 5s client-side hold expires without cancel.
   * When omitted, the UI refuses to fake success and marks the event `failed`.
   */
  onCommit?: (idempotencyKey: string) => void | Promise<void>;
}

export interface UnifiedInboxHandle {
  /**
   * Record a `GuardedEvent` with `state: 'held'` and wait 5s before calling
   * `onCommit(idempotencyKey)`. Clicking `[Cancel (Ns)]` aborts before commit
   * and transitions the event to `'cancelled'`.
   */
  enqueueGuardedAction: (request: GuardedActionRequest) => GuardedEvent | null;
}

export interface UnifiedInboxViewProps {
  agents: readonly AgentState[];
  asks?: readonly OperatorAskView[];
  permissionCards?: readonly LucyPermissionCardView[];
  needsYou?: NeedsYou | null;
  coordinator?: CoordinatorSnapshotState | null;
  pausedSchedules?: PausedSchedulesStatus | null;
  circuitBreakers?: readonly CircuitBreakerSnapshot[];
  githubState?: Record<string, TaskGitHub>;
  lucyNotices?: readonly LucyInboxNotice[];
  relayStatus?: 'ok' | 'error' | 'unknown' | 'disabled';
  relayErrorDetail?: string;
  /** Optional active project filter; excludes other projects and tags fleet-wide items Global. */
  selectedProject?: string | null;
  selectedProjectLabel?: string | null;
  onClearProjectScope?: () => void;
  /** Health signals passed into `computeWorstOfHealth` for honest empty state. */
  connected?: boolean;
  attentionReasons?: readonly string[];
  watchdogPressure?: boolean;
  cpuPercent?: number | null;
  vramPercent?: number | null;
  detectorFireRateHigh?: boolean;
  nowMs?: number;
  /** Compact text-only Lucy Policy link (zero WebGL / zero AvatarDock). */
  lucyPolicyLabel?: string;
  onOpenLucyPolicy?: () => void;
  onOpenAuditLog?: (auditRef?: string) => void;
  onOpenSystem?: () => void;
  quietMode?: boolean;
  onToggleQuietMode?: (next: boolean) => void;
  onOpenItem?: (item: UnifiedInboxItem) => void;
  onSecondaryItemAction?: (item: UnifiedInboxItem) => void;
  onApproveSafe?: (items: UnifiedInboxItem[]) => void | Promise<void>;
  onSnoozeItems?: (items: UnifiedInboxItem[], durationMs: number) => void | Promise<void>;
  /** Optional predicate restricting which items can actually be snoozed upstream. */
  canSnoozeItem?: (item: UnifiedInboxItem) => boolean;
  onDismissItems?: (items: UnifiedInboxItem[]) => void | Promise<void>;
  /** Item IDs currently hidden locally by the operator (non-ask items). */
  ignoredIds?: ReadonlySet<string>;
  /** Clears locally ignored non-ask items so they reappear in the Inbox. */
  onRestoreIgnored?: () => void;
  /** Per-ask sending/refused state for inline `<AskCard>` controls. */
  askSubmit?: Readonly<Record<string, AskSubmitState>>;
  /** Submit an option, custom text reply, or `decline` directly from the Inbox. */
  onAnswerAsk?: (askId: string, choice: AskAnswerChoice) => boolean;
  /** Jump to the asking task when "Open task" is clicked inside an inline `<AskCard>`. */
  onOpenAskTask?: (taskId: string) => boolean;
  /** Explicit PR-close callback; `"Close PR"` only renders when this is wired. */
  onCommitClosePr?: (request: {
    idempotencyKey: string;
    item: UnifiedInboxItem;
  }) => void | Promise<void>;
  onCommitGuardedAction?: (request: {
    idempotencyKey: string;
    item: UnifiedInboxItem;
    action: 'cancel' | 'merge' | 'close';
  }) => void | Promise<void>;
  undoDurationMs?: number;
  guardedHoldMs?: number;
  className?: string;
}

interface PendingBatchUndo {
  id: string;
  kind: 'approve-safe' | 'snooze' | 'dismiss';
  label: string;
  items: UnifiedInboxItem[];
  itemIds: Set<string>;
  remainingMs: number;
  paused: boolean;
}

interface HeldGuardedAction {
  eventId: string;
  idempotencyKey: string;
  auditRef: string;
  source: GuardedEventSource;
  summary: string;
  commitAtMs: number;
  hasCallback: boolean;
  onCommit?: (idempotencyKey: string) => void | Promise<void>;
}

function severityToTone(severity: UnifiedInboxSeverity): TruthTier {
  switch (severity) {
    case 'critical':
      return 'critical';
    case 'action-needed':
      return 'action-needed';
    case 'warning':
      return 'degraded';
    case 'info':
      return 'info';
    case 'done':
      return 'ok';
  }
}

type InboxFilter = 'all' | 'blocking' | 'opinions' | 'prs' | 'system';

const INBOX_FILTER_OPTIONS: ReadonlyArray<{ id: InboxFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'blocking', label: 'Blocking' },
  { id: 'opinions', label: 'Opinions' },
  { id: 'prs', label: 'PRs' },
  { id: 'system', label: 'System' },
];

function matchesInboxFilter(item: UnifiedInboxItem, filter: InboxFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'blocking':
      return !item.isOpinion && item.source !== 'opinion' && item.severity !== 'info' && item.severity !== 'done';
    case 'opinions':
      return Boolean(item.isOpinion) || item.source === 'opinion';
    case 'prs':
      return item.source === 'pr';
    case 'system':
      return (
        item.source === 'breaker'
        || item.source === 'relay'
        || item.source === 'schedule'
        || item.source === 'coordinator'
        || item.source === 'lucy'
      );
  }
}

function formatSecondsCeil(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}

/**
 * Unified Attention Inbox (`/` — I-10).
 *
 * Replaces detached alert surfaces with one ranked queue, reconciled opinion
 * counts, keyboard multi-select (`j`/`k`/`x`/`Shift+J`/`Shift+K`/`Escape`),
 * mobile 44x44px explicit buttons, WCAG 2.2.1 hover/focus-paused 10s `Cmd+Z`
 * undo, and 5s client-held `[Cancel (Ns)]` guarded actions backed by
 * `useGuardedEventsStore`. Contains zero WebGL / zero `AvatarDock` imports.
 */
export const UnifiedInboxView = forwardRef<UnifiedInboxHandle, UnifiedInboxViewProps>(
  function UnifiedInboxView(
    {
      agents,
      asks,
      permissionCards,
      needsYou,
      coordinator,
      pausedSchedules,
      circuitBreakers,
      githubState,
      lucyNotices,
      relayStatus = 'unknown',
      relayErrorDetail,
      selectedProject = null,
      selectedProjectLabel = null,
      onClearProjectScope,
      connected = true,
      attentionReasons = [],
      watchdogPressure = false,
      cpuPercent = null,
      vramPercent = null,
      detectorFireRateHigh = false,
      nowMs,
      lucyPolicyLabel = 'Lucy Policy',
      onOpenLucyPolicy,
      onOpenAuditLog,
      onOpenSystem,
      quietMode: controlledQuietMode,
      onToggleQuietMode,
      onOpenItem,
      onSecondaryItemAction,
      onApproveSafe,
      onSnoozeItems,
      canSnoozeItem,
      onDismissItems,
      ignoredIds,
      onRestoreIgnored,
      askSubmit,
      onAnswerAsk,
      onOpenAskTask,
      onCommitClosePr,
      onCommitGuardedAction,
      undoDurationMs = DEFAULT_UNDO_MS,
      guardedHoldMs = DEFAULT_GUARDED_HOLD_MS,
      className,
    },
    ref,
  ) {
    const recordEvent = useGuardedEventsStore((state) => state.recordEvent);
    const updateEventState = useGuardedEventsStore((state) => state.updateEventState);

    const [internalQuietMode, setInternalQuietMode] = useState(false);
    const quietMode = controlledQuietMode ?? internalQuietMode;

    const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
    const [focusedIndex, setFocusedIndex] = useState<number>(0);
    const [keyboardNavActive, setKeyboardNavActive] = useState<boolean>(false);
    const [activeFilter, setActiveFilter] = useState<InboxFilter>('all');
    const [approveSafeConfirmOpen, setApproveSafeConfirmOpen] = useState(false);
    const [pendingClosePrItem, setPendingClosePrItem] = useState<UnifiedInboxItem | null>(null);
    const [expandedAskIds, setExpandedAskIds] = useState<Set<string>>(() => new Set());
    const anchorIndexRef = useRef<number>(0);
    const cardRefs = useRef<Map<string, HTMLLIElement>>(new Map());

    const [undoBar, setUndoBar] = useState<PendingBatchUndo | null>(null);
    const undoTimerRef = useRef<number | null>(null);
    const undoTickStartedAtRef = useRef<number>(0);
    const undoHoverRef = useRef(false);
    const undoFocusRef = useRef(false);
    const undoBarRef = useRef<HTMLDivElement>(null);
    const undoRemainingRef = useRef<number>(0);
    const undoBarLatestRef = useRef<PendingBatchUndo | null>(null);
    const commitPendingUndoRef = useRef<(pending: PendingBatchUndo, isUnmounting?: boolean) => void>(() => {});

    const [heldActions, setHeldActions] = useState<HeldGuardedAction[]>([]);
    const heldTimersRef = useRef<Map<string, number>>(new Map());
    const [, setCountdownTick] = useState(0);
    const [announcement, setAnnouncement] = useState('');
    const [guardedError, setGuardedError] = useState<string | null>(null);

    undoBarLatestRef.current = undoBar;

    const inboxData = useMemo(
      () =>
        buildUnifiedInboxItems({
          agents,
          asks,
          permissionCards,
          needsYou,
          coordinator,
          pausedSchedules,
          circuitBreakers,
          githubState,
          lucyNotices,
          relayStatus,
          relayErrorDetail,
          selectedProject,
          nowMs,
        }),
      [
        agents,
        asks,
        permissionCards,
        needsYou,
        coordinator,
        pausedSchedules,
        circuitBreakers,
        githubState,
        lucyNotices,
        relayStatus,
        relayErrorDetail,
        selectedProject,
        nowMs,
      ],
    );

    const askById = useMemo(() => {
      const map = new Map<string, OperatorAskView>();
      for (const ask of asks ?? []) map.set(ask.id, ask);
      return map;
    }, [asks]);

    const activeIgnoredCount = useMemo(() => {
      if (!ignoredIds || ignoredIds.size === 0) return 0;
      let count = 0;
      for (const item of inboxData.items) {
        if (!item.askId && ignoredIds.has(item.id)) count += 1;
      }
      return count;
    }, [ignoredIds, inboxData.items]);

    const baseVisibleItems = useMemo(() => {
      return inboxData.items.filter((item) => {
        if (undoBar?.itemIds.has(item.id)) return false;
        if (!item.askId && ignoredIds?.has(item.id)) return false;
        return true;
      });
    }, [ignoredIds, inboxData.items, undoBar]);

    const visibleReconciliation = useMemo(() => {
      if (!undoBar && activeIgnoredCount === 0) return inboxData.reconciliation;
      return computeReconciliationCounts(baseVisibleItems);
    }, [activeIgnoredCount, baseVisibleItems, inboxData.reconciliation, undoBar]);

    const quietFilteredItems = useMemo(() => {
      if (!quietMode) return baseVisibleItems;
      return baseVisibleItems.filter((item) => item.severity !== 'info');
    }, [baseVisibleItems, quietMode]);

    const hiddenByQuietCount = quietMode ? baseVisibleItems.length - quietFilteredItems.length : 0;

    const filterCounts = useMemo(() => {
      const counts: Record<InboxFilter, number> = {
        all: quietFilteredItems.length,
        blocking: 0,
        opinions: 0,
        prs: 0,
        system: 0,
      };
      for (const item of quietFilteredItems) {
        if (matchesInboxFilter(item, 'blocking')) counts.blocking += 1;
        if (matchesInboxFilter(item, 'opinions')) counts.opinions += 1;
        if (matchesInboxFilter(item, 'prs')) counts.prs += 1;
        if (matchesInboxFilter(item, 'system')) counts.system += 1;
      }
      return counts;
    }, [quietFilteredItems]);

    const visibleItems = useMemo(() => {
      if (activeFilter === 'all') return quietFilteredItems;
      return quietFilteredItems.filter((item) => matchesInboxFilter(item, activeFilter));
    }, [activeFilter, quietFilteredItems]);

    useEffect(() => {
      setPendingClosePrItem(null);
    }, [selectedProject]);

    useEffect(() => {
      if (pendingClosePrItem && !visibleItems.some((item) => item.id === pendingClosePrItem.id)) {
        setPendingClosePrItem(null);
      }
    }, [pendingClosePrItem, visibleItems]);

    const toggleAskExpanded = useCallback((askId: string) => {
      setExpandedAskIds((prev) => {
        const next = new Set(prev);
        if (next.has(askId)) next.delete(askId);
        else next.add(askId);
        return next;
      });
    }, []);

    const safeItems = useMemo(
      () => visibleItems.filter((item) => isSafeBatchItem(item)),
      [visibleItems],
    );

    const worstOfHealth = useMemo(
      () =>
        computeWorstOfHealth({
          connected,
          attentionReasons,
          circuitBreakers,
          watchdogPressure,
          cpuPercent,
          vramPercent,
          relayStatus,
          detectorFireRateHigh,
        }),
      [
        connected,
        attentionReasons,
        circuitBreakers,
        watchdogPressure,
        cpuPercent,
        vramPercent,
        relayStatus,
        detectorFireRateHigh,
      ],
    );

    // Clamp focused index and drop selections for items that vanished.
    useEffect(() => {
      if (safeItems.length === 0 && approveSafeConfirmOpen) {
        setApproveSafeConfirmOpen(false);
      }
      if (visibleItems.length === 0) {
        setFocusedIndex(0);
        anchorIndexRef.current = 0;
      } else if (focusedIndex >= visibleItems.length) {
        setFocusedIndex(visibleItems.length - 1);
      }
      const validIds = new Set(visibleItems.map((item) => item.id));
      setSelectedIds((prev) => {
        let changed = false;
        for (const id of prev) {
          if (!validIds.has(id)) {
            changed = true;
            break;
          }
        }
        if (!changed) return prev;
        const next = new Set<string>();
        for (const id of prev) {
          if (validIds.has(id)) next.add(id);
        }
        return next;
      });
    }, [approveSafeConfirmOpen, visibleItems, focusedIndex, safeItems.length]);

    const clearUndoTimer = useCallback(() => {
      if (undoTimerRef.current !== null) {
        window.clearTimeout(undoTimerRef.current);
        undoTimerRef.current = null;
      }
    }, []);

    const commitPendingUndo = useCallback(
      (pending: PendingBatchUndo, isUnmounting = false) => {
        clearUndoTimer();
        undoBarLatestRef.current = null;
        undoHoverRef.current = false;
        undoFocusRef.current = false;
        if (!isUnmounting) {
          setUndoBar(null);
        }
        if (pending.kind === 'approve-safe') {
          void onApproveSafe?.(pending.items);
        } else if (pending.kind === 'snooze') {
          void onSnoozeItems?.(pending.items, DEFAULT_SNOOZE_MS);
        } else {
          void onDismissItems?.(pending.items);
        }
        if (!isUnmounting) {
          setAnnouncement(`Committed: ${pending.label}`);
        }
      },
      [clearUndoTimer, onApproveSafe, onDismissItems, onSnoozeItems],
    );
    commitPendingUndoRef.current = commitPendingUndo;

    const scheduleUndoTimer = useCallback(
      (remainingMs: number) => {
        clearUndoTimer();
        undoRemainingRef.current = remainingMs;
        undoTickStartedAtRef.current = Date.now();
        undoTimerRef.current = window.setTimeout(() => {
          const latest = undoBarLatestRef.current;
          // Invoke via ref so a parent callback update during the undo window is never lost.
          if (latest) commitPendingUndoRef.current(latest);
        }, Math.max(0, remainingMs));
      },
      [clearUndoTimer],
    );

    // Update countdown label every 250ms while an unpaused undo bar or held action is active.
    useEffect(() => {
      const activeUndo = undoBar !== null && !undoBar.paused;
      const activeHeld = heldActions.length > 0;
      if (!activeUndo && !activeHeld) return undefined;
      const interval = window.setInterval(() => {
        setCountdownTick((n) => n + 1);
      }, 250);
      return () => window.clearInterval(interval);
    }, [undoBar?.id, undoBar?.paused, heldActions.length]);

    // Flush unpaused undo commits on unmount (navigating away must not drop
    // queued actions); paused undo bars stay cancelled per WCAG 2.2.1.
    useEffect(() => {
      return () => {
        clearUndoTimer();
        const pendingUndo = undoBarLatestRef.current;
        if (pendingUndo && !pendingUndo.paused) {
          commitPendingUndoRef.current(pendingUndo, true);
        }
        for (const [eventId, timerId] of heldTimersRef.current.entries()) {
          window.clearTimeout(timerId);
          updateEventState(eventId, 'cancelled', {
            summary: 'Cancelled on view unmount before commit',
          });
        }
        heldTimersRef.current.clear();
      };
    }, [clearUndoTimer, updateEventState]);

    const beginBatchUndo = useCallback(
      (kind: PendingBatchUndo['kind'], items: UnifiedInboxItem[], label: string) => {
        if (items.length === 0) return;
        // Flush any existing pending undo immediately so work is never silently dropped.
        const prev = undoBarLatestRef.current;
        if (prev) {
          commitPendingUndo(prev);
        }
        const pending: PendingBatchUndo = {
          id: `undo-${generateUuidV7()}`,
          kind,
          label,
          items,
          itemIds: new Set(items.map((item) => item.id)),
          remainingMs: undoDurationMs,
          paused: false,
        };
        undoHoverRef.current = false;
        undoFocusRef.current = false;
        setUndoBar(pending);
        setSelectedIds(new Set());
        setAnnouncement(`${label}. Press Command Z or click Undo within ${formatSecondsCeil(undoDurationMs)} seconds.`);
        scheduleUndoTimer(undoDurationMs);
      },
      [commitPendingUndo, scheduleUndoTimer, undoDurationMs],
    );

    const handleUndo = useCallback(() => {
      const latest = undoBarLatestRef.current;
      if (!latest) return;
      clearUndoTimer();
      undoHoverRef.current = false;
      undoFocusRef.current = false;
      setUndoBar(null);
      setAnnouncement(`Undid: ${latest.label}`);
    }, [clearUndoTimer]);

    const syncUndoPaused = useCallback(() => {
      const latest = undoBarLatestRef.current;
      if (!latest) return;
      const shouldPause = undoHoverRef.current || undoFocusRef.current;
      if (shouldPause && !latest.paused) {
        const elapsed = Math.max(0, Date.now() - undoTickStartedAtRef.current);
        const remaining = Math.max(0, undoRemainingRef.current - elapsed);
        undoRemainingRef.current = remaining;
        clearUndoTimer();
        setUndoBar((prev) => (prev ? { ...prev, paused: true, remainingMs: remaining } : null));
      } else if (!shouldPause && latest.paused) {
        const remaining = Math.max(0, undoRemainingRef.current);
        setUndoBar((prev) => (prev ? { ...prev, paused: false, remainingMs: remaining } : null));
        scheduleUndoTimer(remaining);
      }
    }, [clearUndoTimer, scheduleUndoTimer]);

    // Guarded 5s client-held action enqueue + cancel.
    const commitHeldAction = useCallback(
      async (action: HeldGuardedAction) => {
        heldTimersRef.current.delete(action.eventId);
        setHeldActions((prev) => prev.filter((entry) => entry.eventId !== action.eventId));

        if (!action.onCommit) {
          // Never fake success when no server callback was provided.
          updateEventState(action.eventId, 'failed', {
            summary: `${action.summary} (blocked: server callback required)`,
          });
          setGuardedError(
            `Did not execute "${action.summary}": external mutation requires a server callback (onCommit).`,
          );
          setAnnouncement(`Action blocked: server callback required for ${action.summary}`);
          return;
        }

        try {
          await action.onCommit(action.idempotencyKey);
          updateEventState(action.eventId, 'committed');
          setGuardedError(null);
          setAnnouncement(`Committed ${action.summary}`);
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Mutation failed';
          updateEventState(action.eventId, 'failed', {
            summary: `${action.summary} (failed: ${message})`,
          });
          setGuardedError(`Failed to commit "${action.summary}": ${message}`);
          setAnnouncement(`Action failed: ${action.summary}`);
        }
      },
      [updateEventState],
    );

    const enqueueGuardedAction = useCallback(
      (request: GuardedActionRequest): GuardedEvent | null => {
        const now = Date.now();
        const idempotencyKey = request.idempotencyKey ?? `guarded-${generateUuidV7(now)}`;
        const commitAtMs = now + guardedHoldMs;
        const commitAtIso = new Date(commitAtMs).toISOString();

        const { event, duplicate } = recordEvent({
          idempotencyKey,
          source: request.source,
          actor: request.actor ?? 'operator',
          state: 'held',
          summary: request.summary,
          commitAt: commitAtIso,
          reversibleUntil: commitAtIso,
          details: request.details,
          nowMs: now,
        });

        if (duplicate) {
          return event;
        }

        setGuardedError(null);
        const held: HeldGuardedAction = {
          eventId: event.eventId,
          idempotencyKey,
          auditRef: event.auditRef,
          source: request.source,
          summary: request.summary,
          commitAtMs,
          hasCallback: Boolean(request.onCommit),
          onCommit: request.onCommit,
        };

        setHeldActions((prev) => [held, ...prev]);
        setAnnouncement(
          `Queued ${request.summary}. Click Cancel within ${formatSecondsCeil(guardedHoldMs)} seconds to abort.`,
        );

        const timerId = window.setTimeout(() => {
          void commitHeldAction(held);
        }, guardedHoldMs);
        heldTimersRef.current.set(event.eventId, timerId);

        return event;
      },
      [commitHeldAction, guardedHoldMs, recordEvent],
    );

    useImperativeHandle(ref, () => ({ enqueueGuardedAction }), [enqueueGuardedAction]);

    const handleCancelHeldAction = useCallback(
      (eventId: string) => {
        const timerId = heldTimersRef.current.get(eventId);
        if (timerId !== undefined) {
          window.clearTimeout(timerId);
          heldTimersRef.current.delete(eventId);
        }
        const target = heldActions.find((entry) => entry.eventId === eventId);
        setHeldActions((prev) => prev.filter((entry) => entry.eventId !== eventId));
        updateEventState(eventId, 'cancelled');
        setAnnouncement(target ? `Cancelled ${target.summary}` : 'Guarded action cancelled');
      },
      [heldActions, updateEventState],
    );

    const handleToggleSelect = useCallback((itemId: string, index: number) => {
      setFocusedIndex(index);
      anchorIndexRef.current = index;
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(itemId)) {
          next.delete(itemId);
        } else {
          next.add(itemId);
        }
        return next;
      });
    }, []);

    const handleToggleQuietMode = useCallback(() => {
      const next = !quietMode;
      if (controlledQuietMode === undefined) setInternalQuietMode(next);
      onToggleQuietMode?.(next);
    }, [controlledQuietMode, onToggleQuietMode, quietMode]);

    // Cmd/Ctrl+Z undo while active (outside editable targets).
    useEffect(() => {
      if (!undoBar) return undefined;
      const onKeyDown = (event: KeyboardEvent) => {
        if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === 'z') {
          if (isEditableTarget(event.target)) return;
          event.preventDefault();
          handleUndo();
        }
      };
      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    }, [handleUndo, undoBar]);

    const handleListKeyDown = useCallback(
      (event: React.KeyboardEvent<HTMLDivElement>) => {
        if (event.key === 'Escape' && expandedAskIds.size > 0) {
          const target = event.target;
          const inAskEmbed = target instanceof Element && Boolean(target.closest('.inbox-card__ask-embed'));
          if (inAskEmbed) {
            event.preventDefault();
            event.stopPropagation();
            setExpandedAskIds(new Set());
            setAnnouncement('Question collapsed');
            return;
          }
        }
        if (isEditableTarget(event.target)) return;

        if (event.key === 'Escape') {
          if (pendingClosePrItem) {
            event.preventDefault();
            event.stopPropagation();
            setPendingClosePrItem(null);
            setAnnouncement('Close PR cancelled');
            return;
          }
          if (approveSafeConfirmOpen) {
            event.preventDefault();
            event.stopPropagation();
            setApproveSafeConfirmOpen(false);
            setAnnouncement('Batch approve cancelled');
            return;
          }
          if (expandedAskIds.size > 0) {
            event.preventDefault();
            event.stopPropagation();
            setExpandedAskIds(new Set());
            setAnnouncement('Question collapsed');
            return;
          }
          if (selectedIds.size > 0) {
            event.preventDefault();
            event.stopPropagation();
            setSelectedIds(new Set());
            setAnnouncement('Selection cleared');
          }
          return;
        }

        if (event.metaKey || event.ctrlKey || event.altKey) return;
        if (visibleItems.length === 0) return;

        const key = event.key;
        if (key === 'Enter' && !event.shiftKey) {
          if (event.target instanceof HTMLElement && event.target.closest('button, a, summary, [role="button"]')) {
            return;
          }
          const focused = visibleItems[focusedIndex];
          if (focused) {
            if (focused.askId && onAnswerAsk && askById.has(focused.askId)) {
              event.preventDefault();
              toggleAskExpanded(focused.askId);
              return;
            }
            if (onOpenItem) {
              event.preventDefault();
              onOpenItem(focused);
            }
          }
          return;
        }
        if (key === 'j' || key === 'J' || key === 'ArrowDown') {
          event.preventDefault();
          setKeyboardNavActive(true);
          const nextIdx = Math.min(visibleItems.length - 1, focusedIndex + 1);
          setFocusedIndex(nextIdx);
          const nextItem = visibleItems[nextIdx];
          if (nextItem) cardRefs.current.get(nextItem.id)?.scrollIntoView?.({ block: 'nearest' });
          if (event.shiftKey) {
            const start = Math.min(anchorIndexRef.current, nextIdx);
            const end = Math.max(anchorIndexRef.current, nextIdx);
            setSelectedIds((prev) => {
              const next = new Set(prev);
              for (let i = start; i <= end; i += 1) {
                const entry = visibleItems[i];
                if (entry) next.add(entry.id);
              }
              return next;
            });
          } else {
            anchorIndexRef.current = nextIdx;
          }
          return;
        }

        if (key === 'k' || key === 'K' || key === 'ArrowUp') {
          event.preventDefault();
          setKeyboardNavActive(true);
          const prevIdx = Math.max(0, focusedIndex - 1);
          setFocusedIndex(prevIdx);
          const prevItem = visibleItems[prevIdx];
          if (prevItem) cardRefs.current.get(prevItem.id)?.scrollIntoView?.({ block: 'nearest' });
          if (event.shiftKey) {
            const start = Math.min(anchorIndexRef.current, prevIdx);
            const end = Math.max(anchorIndexRef.current, prevIdx);
            setSelectedIds((prev) => {
              const next = new Set(prev);
              for (let i = start; i <= end; i += 1) {
                const entry = visibleItems[i];
                if (entry) next.add(entry.id);
              }
              return next;
            });
          } else {
            anchorIndexRef.current = prevIdx;
          }
          return;
        }

        if (key === 'x' && !event.shiftKey) {
          event.preventDefault();
          setKeyboardNavActive(true);
          const focused = visibleItems[focusedIndex];
          if (focused) handleToggleSelect(focused.id, focusedIndex);
        }
      },
      [approveSafeConfirmOpen, askById, expandedAskIds.size, focusedIndex, handleToggleSelect, onAnswerAsk, onOpenItem, pendingClosePrItem, selectedIds.size, toggleAskExpanded, visibleItems],
    );

    const selectedItems = useMemo(
      () => visibleItems.filter((item) => selectedIds.has(item.id)),
      [selectedIds, visibleItems],
    );
    const isItemSnoozable = useCallback(
      (item: UnifiedInboxItem) => Boolean(onSnoozeItems) && (canSnoozeItem ? canSnoozeItem(item) : true),
      [canSnoozeItem, onSnoozeItems],
    );
    const snoozableSelectedItems = useMemo(
      () => selectedItems.filter(isItemSnoozable),
      [isItemSnoozable, selectedItems],
    );

    const undoDisplayMs = undoBar
      ? undoBar.paused
        ? undoRemainingRef.current
        : Math.max(0, undoRemainingRef.current - (Date.now() - undoTickStartedAtRef.current))
      : 0;

    return (
      <section
        className={['inbox-view', className].filter(Boolean).join(' ')}
        data-testid="unified-inbox-view"
        aria-label="Unified Attention Inbox"
        tabIndex={-1}
        onKeyDown={handleListKeyDown}
      >
        <div
          className="sr-only"
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid="inbox-live-polite"
        >
          {announcement}
        </div>

        {/* Header */}
        <header className="inbox-header">
          <div className="inbox-header__titles">
            <h1 className="inbox-header__heading">
              <span>Needs Your Attention</span>
              <span className="inbox-header__count tnum" data-testid="inbox-total-count">
                ({visibleReconciliation.totalCount})
              </span>
            </h1>
            <p className="inbox-header__reconciliation tnum" data-testid="inbox-reconciliation">
              Reconciled: {formatReconciliationLine(visibleReconciliation)}
              {hiddenByQuietCount > 0 ? ` (${hiddenByQuietCount} hidden by Quiet mode)` : ''}
            </p>
            {selectedProject && (
              <div className="inbox-scope-chip" data-testid="inbox-scope-chip">
                <span>Scoped to {selectedProjectLabel || selectedProject}</span>
                {onClearProjectScope && (
                  <button
                    type="button"
                    className="inbox-scope-clear"
                    data-testid="inbox-scope-clear-btn"
                    onClick={onClearProjectScope}
                  >
                    Show all
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="inbox-header__actions">
            <Button
              variant="secondary"
              size="sm"
              disabled={!onApproveSafe || safeItems.length === 0}
              aria-expanded={approveSafeConfirmOpen}
              data-testid="inbox-approve-safe-btn"
              onClick={() => {
                if (!onApproveSafe || safeItems.length === 0) return;
                setApproveSafeConfirmOpen(true);
                setAnnouncement(
                  `Confirm approving ${safeItems.length} safe item${safeItems.length === 1 ? '' : 's'}.`,
                );
              }}
            >
              Approve safe ({safeItems.length})
            </Button>

            {snoozableSelectedItems.length > 0 && (
              <Button
                variant="secondary"
                size="sm"
                data-testid="inbox-snooze-batch-btn"
                onClick={() =>
                  beginBatchUndo(
                    'snooze',
                    snoozableSelectedItems,
                    `Snoozed ${snoozableSelectedItems.length} item${snoozableSelectedItems.length === 1 ? '' : 's'} for 30m`,
                  )
                }
              >
                Snooze 30m ({snoozableSelectedItems.length})
              </Button>
            )}

            {activeIgnoredCount > 0 && onRestoreIgnored && (
              <Button
                variant="ghost"
                size="sm"
                data-testid="inbox-restore-ignored-btn"
                onClick={() => {
                  onRestoreIgnored();
                  setAnnouncement(
                    `Restored ${activeIgnoredCount} ignored item${activeIgnoredCount === 1 ? '' : 's'}.`,
                  );
                }}
              >
                {`Restore ignored (${activeIgnoredCount})`}
              </Button>
            )}

            <button
              type="button"
              className={`inbox-quiet-toggle${quietMode ? ' inbox-quiet-toggle--active' : ''}`}
              aria-pressed={quietMode}
              title="Hide low-priority informational items"
              data-testid="inbox-quiet-toggle"
              onClick={handleToggleQuietMode}
            >
              Quiet mode
            </button>

            <button
              type="button"
              className="inbox-policy-link"
              title="Open Settings (Lucy & policy)"
              aria-label="Open Settings (Lucy & policy)"
              data-testid="inbox-lucy-policy-link"
              onClick={() => {
                if (onOpenLucyPolicy) {
                  onOpenLucyPolicy();
                } else {
                  onOpenAuditLog?.();
                }
              }}
            >
              <span>{lucyPolicyLabel}</span>
              <Icon name="chevron-right" size={16} />
            </button>
          </div>
        </header>

        {/* Non-blocking health strip when system attention reasons exist */}
        {attentionReasons.length > 0 && (
          <div className="inbox-health-strip" role="status" data-testid="inbox-health-strip">
            <span className="inbox-health-strip__text">
              System degraded: {attentionReasons.join(' · ')}
            </span>
            {onOpenSystem && (
              <Button
                variant="ghost"
                size="sm"
                className="inbox-health-strip__btn"
                data-testid="inbox-health-strip-system-btn"
                onClick={onOpenSystem}
              >
                Open System
              </Button>
            )}
          </div>
        )}

        {/* Quiet mode active caption */}
        {hiddenByQuietCount > 0 && (
          <div className="inbox-quiet-banner" role="status" data-testid="inbox-quiet-banner">
            <span className="tnum">
              Quiet mode active — {hiddenByQuietCount} info hidden
            </span>
            <Button
              variant="ghost"
              size="sm"
              className="inbox-quiet-banner__btn"
              data-testid="inbox-quiet-show-all-btn"
              onClick={handleToggleQuietMode}
            >
              Show all
            </Button>
          </div>
        )}

        {/* Category filter pills */}
        {inboxData.items.length > 0 && (
          <div
            className="inbox-filter-bar"
            role="group"
            aria-label="Filter inbox items"
            data-testid="inbox-filter-bar"
          >
            {INBOX_FILTER_OPTIONS.map((option) => {
              const active = activeFilter === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  className={`inbox-filter-chip${active ? ' inbox-filter-chip--active' : ''}`}
                  aria-pressed={active}
                  data-testid={`inbox-filter-chip-${option.id}`}
                  onClick={() => {
                    setActiveFilter(option.id);
                    setFocusedIndex(0);
                    anchorIndexRef.current = 0;
                  }}
                >
                  <span>{option.label}</span>
                  <span className="inbox-filter-chip__count tnum">{filterCounts[option.id]}</span>
                </button>
              );
            })}
          </div>
        )}

        {/* Two-step confirmation step for batch Approve safe */}
        {approveSafeConfirmOpen && safeItems.length > 0 && (
          <div
            className="inbox-confirm-bar"
            role="region"
            aria-label="Confirm batch approve safe"
            data-testid="inbox-approve-safe-confirm"
          >
            <div className="inbox-confirm-bar__copy">
              <strong className="inbox-confirm-bar__title">
                {`Approve ${safeItems.length} safe item${safeItems.length === 1 ? '' : 's'}?`}
              </strong>
              <span className="inbox-confirm-bar__detail">
                {safeItems.slice(0, 3).map((item) => item.title).join(' · ')}
                {safeItems.length > 3 ? ` · +${safeItems.length - 3} more` : ''}
                {` · ${formatSecondsCeil(undoDurationMs)}s Undo follows after confirming.`}
              </span>
            </div>
            <div className="inbox-confirm-bar__actions">
              <Button
                variant="primary"
                size="sm"
                className="inbox-confirm-bar__btn"
                data-testid="inbox-approve-safe-confirm-btn"
                onClick={() => {
                  setApproveSafeConfirmOpen(false);
                  beginBatchUndo(
                    'approve-safe',
                    safeItems,
                    `Approved ${safeItems.length} safe item${safeItems.length === 1 ? '' : 's'}`,
                  );
                }}
              >
                {`Confirm approve (${safeItems.length})`}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="inbox-confirm-bar__btn"
                data-testid="inbox-approve-safe-cancel-btn"
                onClick={() => {
                  setApproveSafeConfirmOpen(false);
                  setAnnouncement('Batch approve cancelled');
                }}
              >
                Cancel
              </Button>
            </div>
          </div>
        )}

        {/* Two-step confirmation step for Close PR before entering the 5s guarded hold */}
        {pendingClosePrItem?.prRef && onCommitClosePr && (
          <div
            className="inbox-confirm-bar"
            role="region"
            aria-label="Confirm close pull request"
            data-testid="inbox-close-pr-confirm"
          >
            <div className="inbox-confirm-bar__copy">
              <strong className="inbox-confirm-bar__title">
                {`Close ${pendingClosePrItem.prRef.repo} #${pendingClosePrItem.prRef.number}?`}
              </strong>
              <span className="inbox-confirm-bar__detail">
                {`${pendingClosePrItem.prRef.title} · ${formatSecondsCeil(guardedHoldMs)}s guarded hold follows after confirming.`}
              </span>
            </div>
            <div className="inbox-confirm-bar__actions">
              <Button
                variant="destructive"
                size="sm"
                className="inbox-confirm-bar__btn"
                data-testid="inbox-close-pr-confirm-btn"
                onClick={() => {
                  const target = pendingClosePrItem;
                  setPendingClosePrItem(null);
                  if (!target.prRef) return;
                  const key = `pr-close:${target.prRef.owner}/${target.prRef.repo}#${target.prRef.number}:${generateUuidV7()}`;
                  enqueueGuardedAction({
                    idempotencyKey: key,
                    source: 'pr',
                    summary: `Close ${target.prRef.repo} #${target.prRef.number}`,
                    details: {
                      owner: target.prRef.owner,
                      repo: target.prRef.repo,
                      number: target.prRef.number,
                    },
                    onCommit: (idempotencyKey) =>
                      onCommitClosePr({ idempotencyKey, item: target }),
                  });
                }}
              >
                Confirm close PR
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="inbox-confirm-bar__btn"
                data-testid="inbox-close-pr-cancel-btn"
                onClick={() => {
                  setPendingClosePrItem(null);
                  setAnnouncement('Close PR cancelled');
                }}
              >
                Cancel
              </Button>
            </div>
          </div>
        )}

        {/* Guarded 5s client-held action bar(s) */}
        {heldActions.map((action) => {
          const secsLeft = formatSecondsCeil(action.commitAtMs - Date.now());
          return (
            <div
              key={action.eventId}
              className="inbox-guarded-bar"
              role="region"
              aria-label={`Guarded action: ${action.summary}`}
              data-testid="inbox-guarded-bar"
              data-idempotency-key={action.idempotencyKey}
            >
              <div className="inbox-guarded-bar__copy">
                <strong className="inbox-guarded-bar__title">{action.summary}</strong>
                <span className="inbox-guarded-bar__meta tnum">
                  Held {secsLeft}s before commit (Idempotency-Key attached) · Audit {action.auditRef}
                </span>
                {!action.hasCallback && (
                  <span className="inbox-guarded-bar__warning" data-testid="inbox-guarded-no-callback">
                    External mutation requires a server callback (onCommit); will not fake success.
                  </span>
                )}
              </div>
              <Button
                variant="destructive"
                size="sm"
                className="inbox-guarded-bar__cancel tnum"
                data-testid="inbox-guarded-cancel-btn"
                onClick={() => handleCancelHeldAction(action.eventId)}
              >
                Cancel ({secsLeft}s)
              </Button>
            </div>
          );
        })}

        {guardedError && (
          <div className="inbox-guarded-error" role="alert" data-testid="inbox-guarded-error">
            <span>{guardedError}</span>
            <Button variant="ghost" size="sm" onClick={() => setGuardedError(null)}>
              Dismiss
            </Button>
          </div>
        )}

        {/* Mobile hint strip */}
        <div className="inbox-mobile-hint">
          <span className="tnum">INBOX · {visibleReconciliation.totalCount}</span>
          <span>Tap or swipe</span>
        </div>

        {/* Main ranked list or honest empty state */}
        {visibleItems.length === 0 ? (
          quietFilteredItems.length > 0 && activeFilter !== 'all' ? (
            <div className="inbox-empty" data-testid="inbox-filtered-empty">
              <h2 className="inbox-empty__title">No items match this filter</h2>
              <p className="inbox-empty__detail">
                {`${quietFilteredItems.length} item${quietFilteredItems.length === 1 ? '' : 's'} remain outside the selected category.`}
              </p>
              <Button
                variant="secondary"
                size="sm"
                data-testid="inbox-clear-filter-btn"
                onClick={() => {
                  setActiveFilter('all');
                  setFocusedIndex(0);
                  anchorIndexRef.current = 0;
                }}
              >
                Clear filter
              </Button>
            </div>
          ) : hiddenByQuietCount > 0 ? (
            <div className="inbox-empty" data-testid="inbox-quiet-empty">
              <h2 className="inbox-empty__title">All remaining items are hidden by Quiet mode</h2>
              <p className="inbox-empty__detail tnum">
                {`${hiddenByQuietCount} informational item${hiddenByQuietCount === 1 ? '' : 's'} hidden.`}
              </p>
              <Button
                variant="secondary"
                size="sm"
                data-testid="inbox-quiet-empty-show-all-btn"
                onClick={handleToggleQuietMode}
              >
                Show all
              </Button>
            </div>
          ) : (
            <div
              className={`inbox-empty inbox-empty--${worstOfHealth.tier}`}
              data-testid="inbox-empty-state"
              data-health-tier={worstOfHealth.tier}
            >
              <Badge
                tone={
                  worstOfHealth.tier === 'critical'
                    ? 'critical'
                    : worstOfHealth.tier === 'degraded'
                      ? 'degraded'
                      : 'ok'
                }
              >
                {worstOfHealth.label}
              </Badge>
              <h2 className="inbox-empty__title">
                {worstOfHealth.tier === 'ok'
                  ? 'All clear — nothing needs your attention.'
                  : `Queue empty, but system health is ${worstOfHealth.label}`}
              </h2>
              <p className="inbox-empty__detail">
                {worstOfHealth.tier === 'ok'
                  ? 'All tracked findings, asks, schedules, relay checks, and PR signals are clear.'
                  : worstOfHealth.detail}
              </p>
            </div>
          )
        ) : (
          <ul className="inbox-list" role="list" data-testid="inbox-list">
            {visibleItems.map((item, index) => {
              const isSelected = selectedIds.has(item.id);
              const isFocused = keyboardNavActive && index === focusedIndex;
              const isCriticalNonAsk = !item.askId && item.severity === 'critical';
              const tone = severityToTone(item.severity);

              return (
                <li
                  key={item.id}
                  ref={(el) => {
                    if (el) cardRefs.current.set(item.id, el);
                    else cardRefs.current.delete(item.id);
                  }}
                  className={[
                    'inbox-card',
                    `inbox-card--${item.severity}`,
                    isSelected ? 'inbox-card--selected' : undefined,
                    isFocused ? 'inbox-card--focused' : undefined,
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  data-testid="inbox-card"
                  data-source={item.source}
                  data-severity={item.severity}
                  data-selected={isSelected ? 'true' : 'false'}
                  data-focused={isFocused ? 'true' : 'false'}
                  onClick={() => {
                    setKeyboardNavActive(true);
                    setFocusedIndex(index);
                    anchorIndexRef.current = index;
                  }}
                >
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={isSelected}
                    aria-label={`Select ${item.title}`}
                    className="inbox-card__check"
                    data-testid="inbox-card-checkbox"
                    onClick={(event) => {
                      event.stopPropagation();
                      handleToggleSelect(item.id, index);
                    }}
                  >
                    <span className="inbox-card__check-box" aria-hidden="true">
                      {isSelected && <Icon name="check" size={16} />}
                    </span>
                  </button>

                  <div className="inbox-card__body">
                    <div className="inbox-card__top">
                      <Badge tone={tone} data-testid="inbox-card-badge">
                        {item.sourceLabel}
                      </Badge>
                      {selectedProject && item.isGlobal && (
                        <Badge tone="info" data-testid="inbox-card-global-badge">
                          Global
                        </Badge>
                      )}
                      {item.projectLabel && (
                        <span className="inbox-card__project">{item.projectLabel}</span>
                      )}
                      {item.auditRef && (
                        <button
                          type="button"
                          className="inbox-card__audit-link"
                          onClick={(event) => {
                            event.stopPropagation();
                            onOpenAuditLog?.(item.auditRef);
                          }}
                        >
                          {item.auditRef}
                        </button>
                      )}
                    </div>

                    <h2 className="inbox-card__title">{item.title}</h2>
                    <p className="inbox-card__summary">{item.summary}</p>
                    {item.rawDetail && (
                      <details className="inbox-card__raw-detail">
                        <summary>Technical detail</summary>
                        <code>{item.rawDetail}</code>
                      </details>
                    )}
                    {item.askId && onAnswerAsk && expandedAskIds.has(item.askId) && askById.get(item.askId) && (
                      <ul
                        className="inbox-card__ask-embed"
                        role="list"
                        data-testid="inbox-card-ask-panel"
                        data-ask-id={item.askId}
                        onClick={(event) => event.stopPropagation()}
                      >
                        <AskCard
                          ask={askById.get(item.askId)!}
                          submit={askSubmit?.[item.askId]}
                          nowMs={nowMs ?? Date.now()}
                          onAnswer={onAnswerAsk}
                          onDismiss={() => toggleAskExpanded(item.askId!)}
                          onOpenTask={onOpenAskTask}
                          onCollapse={() => toggleAskExpanded(item.askId!)}
                        />
                      </ul>
                    )}
                  </div>

                  <div className="inbox-card__actions">
                    <Button
                      variant={item.severity === 'critical' || item.severity === 'action-needed' ? 'primary' : 'secondary'}
                      size="sm"
                      className="inbox-card__btn"
                      data-testid="inbox-card-primary-btn"
                      aria-expanded={
                        item.askId && onAnswerAsk && askById.has(item.askId)
                          ? expandedAskIds.has(item.askId)
                          : undefined
                      }
                      onClick={(event) => {
                        event.stopPropagation();
                        if (item.askId && onAnswerAsk && askById.has(item.askId)) {
                          toggleAskExpanded(item.askId);
                          return;
                        }
                        onOpenItem?.(item);
                      }}
                    >
                      {item.askId && onAnswerAsk && askById.has(item.askId) && expandedAskIds.has(item.askId)
                        ? 'Hide'
                        : item.primaryActionLabel}
                    </Button>

                    {item.secondaryActionLabel && (
                      item.secondaryActionLabel === 'Snooze'
                        ? isItemSnoozable(item) && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="inbox-card__btn"
                            data-testid="inbox-card-secondary-btn"
                            onClick={(event) => {
                              event.stopPropagation();
                              beginBatchUndo('snooze', [item], `Snoozed "${item.title}" for 30m`);
                            }}
                          >
                            Snooze
                          </Button>
                        )
                        : item.secondaryActionLabel === 'Skip'
                          ? Boolean(onDismissItems) && !item.isSystem && (
                            <Button
                              variant="ghost"
                              size="sm"
                              className="inbox-card__btn"
                              data-testid="inbox-card-secondary-btn"
                              onClick={(event) => {
                                event.stopPropagation();
                                beginBatchUndo('dismiss', [item], `Skipped "${item.title}"`);
                              }}
                            >
                              Skip
                            </Button>
                          )
                          : (
                            <Button
                              variant="ghost"
                              size="sm"
                              className="inbox-card__btn"
                              data-testid="inbox-card-secondary-btn"
                              onClick={(event) => {
                                event.stopPropagation();
                                onSecondaryItemAction?.(item);
                              }}
                            >
                              {item.secondaryActionLabel}
                            </Button>
                          )
                    )}

                    {Boolean(onDismissItems) && item.secondaryActionLabel !== 'Skip' && !item.isSystem && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="inbox-card__btn"
                        data-testid="inbox-card-skip-btn"
                        aria-label={
                          item.askId
                            ? `Dismiss (don't answer) "${item.title}"`
                            : isCriticalNonAsk
                              ? `Hide critical alert "${item.title}"`
                              : `Skip "${item.title}"`
                        }
                        title={
                          item.askId
                            ? 'Close this question without answering; the task decides by itself'
                            : isCriticalNonAsk
                              ? 'Hide this critical alert locally (restorable via Restore ignored)'
                              : 'Hide this item from the Inbox'
                        }
                        onClick={(event) => {
                          event.stopPropagation();
                          const label = item.askId
                            ? `Dismissed "${item.title}" — won't answer`
                            : isCriticalNonAsk
                              ? `Hid "${item.title}" (restorable via Restore ignored)`
                              : `Skipped "${item.title}"`;
                          beginBatchUndo('dismiss', [item], label);
                        }}
                      >
                        {item.askId ? 'Dismiss' : isCriticalNonAsk ? 'Hide' : 'Skip'}
                      </Button>
                    )}

                    {item.prRef && onCommitClosePr && (
                      <Button
                        variant="destructive"
                        size="sm"
                        className="inbox-card__btn"
                        data-testid="inbox-card-guarded-close-btn"
                        onClick={(event) => {
                          event.stopPropagation();
                          setPendingClosePrItem(item);
                          setAnnouncement(
                            `Confirm closing ${item.prRef!.repo} #${item.prRef!.number}.`,
                          );
                        }}
                      >
                        Close PR
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {/* WCAG 2.2.1 hover/focus-paused 10s Cmd+Z Undo bar */}
        {undoBar && (
          <div
            ref={undoBarRef}
            role="region"
            aria-label="Undo pending action"
            className={`inbox-undo-bar${undoBar.paused ? ' inbox-undo-bar--paused' : ''}`}
            data-testid="inbox-undo-bar"
            data-paused={undoBar.paused ? 'true' : 'false'}
            onMouseEnter={() => {
              undoHoverRef.current = true;
              syncUndoPaused();
            }}
            onMouseLeave={() => {
              undoHoverRef.current = false;
              syncUndoPaused();
            }}
            onFocus={() => {
              undoFocusRef.current = true;
              syncUndoPaused();
            }}
            onBlur={(event) => {
              if (!undoBarRef.current?.contains(event.relatedTarget as Node | null)) {
                undoFocusRef.current = false;
                syncUndoPaused();
              }
            }}
          >
            <div className="inbox-undo-bar__text">
              <span>{undoBar.label}</span>
              <span className="inbox-undo-bar__timer tnum" data-testid="inbox-undo-timer">
                {undoBar.paused
                  ? `Paused (${formatSecondsCeil(undoDisplayMs)}s left)`
                  : `Committing in ${formatSecondsCeil(undoDisplayMs)}s`}
              </span>
            </div>
            <Button
              variant="secondary"
              size="sm"
              className="inbox-undo-bar__btn"
              data-testid="inbox-undo-btn"
              onClick={handleUndo}
            >
              <span>Undo</span>
              <kbd className="inbox-kbd" aria-hidden="true">Cmd+Z</kbd>
            </Button>
          </div>
        )}
      </section>
    );
  },
);
