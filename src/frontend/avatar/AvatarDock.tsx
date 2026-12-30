/**
 * The optional avatar panel: Lucy's column, docked to the right edge of the dashboard. The dashboard
 * shrinks to make room for it instead of being covered. It shows a 3D character who lip-syncs what
 * Kookr says aloud: the spoken summaries played by the speaker buttons on tasks, and the questions
 * tasks ask the operator (described below).
 *
 * The column is as tall as the window and 380 px wide by default; its left edge can be dragged
 * (`ColumnResizer.tsx`, from 320 px up to half the window) and the width is remembered. The page keeps at least 1000 px: in a
 * window too narrow for that (769 to 1319 px) the column floats over the page instead of taking room from
 * it, and a wide saved width is capped so the page keeps its 1000 px (the cap is not saved). On a window of
 * 768 px and below it is a full-width sheet over the page (`avatarColumnLayout` decides). It minimises to a round bubble in the bottom-right
 * corner, which brings the page back to full width. While minimised the 3D view is shut down completely,
 * and the bubble shows a still image, so a minimised panel uses no GPU. Hovering or focusing the bubble
 * shows a small card that spells out what its badge and dot mean. When a question or a permission prompt is
 * waiting, the bubble grows into a card with the decision and its buttons (`BubbleDecisionCard.tsx`, when and
 * which in `bubble-decision.ts`); it never takes focus and waits while the operator types.
 *
 * "Lucy's room", called the desk in the interface, is the fourth layout: she takes the whole window and covers the
 * dashboard, which stays mounted underneath. The header's Desk button enters it and, as "Back to dashboard",
 * leaves it; so does a keyboard shortcut (Alt+Shift+L by default, `lucy_room_toggle`), also from the minimised
 * bubble. From 1500 px wide the desk is three labelled columns under a one-line header (name and state, a plain
 * summary such as "7 running · 2 need you", Talk, Replay last, Back to dashboard): Decisions (everything that waits
 * on the operator, `WaitingTray.tsx` with `desk.ts`'s words), Fleet (what runs and what finished today,
 * `DeskFleet.tsx`) and the Conversation (her 3D view as a portrait, the thread, the composer: at most 760 px wide,
 * centred). From 1100 px Decisions and Fleet are stacked in one left column; narrower, the desk is the column's own
 * stack at full width (`avatarDeskColumns` decides). It is the same element with the same children in the same
 * places, laid out again by the stylesheet, so the switch unmounts nothing: the 3D view keeps running, a half-typed
 * message and the scroll position stay. The desk belongs to one browser tab (`store/avatar-panel-prefs.ts`): it is
 * open there whatever the shared "minimised" choice says, does not set `--lucy-column-width`, and "Open task"
 * from inside it leaves it so the task is on screen. While it is shown the dock tells the page where the
 * conversation starts (`--lucy-desk-left`), so the dashboard's toasts stand above the composer.
 *
 * From top to bottom the column holds:
 *  - the header: her name, what she is doing, Replay last, Desk, Minimise;
 *  - the 3D view, 120 px tall (it gives up height only when an unfolded "Waiting on you" list needs the room);
 *  - the strip "Waiting on you" (`WaitingTray.tsx`), one line until it is unfolded: permission cards, the
 *    questions tasks ask the operator (`kookr ask`, the same question that goes to Telegram; Lucy reads one
 *    out once when it arrives), and a folded row for opinion requests from tasks that have already ended.
 *    Answering there closes the question on Telegram too, and an answer given on Telegram turns the card
 *    into "Answered on Telegram";
 *  - the conversation thread (`LucyThread.tsx`), a chat that always keeps 45% of the column: what the operator
 *    typed, the Talk exchanges, every message she said aloud, what became of the launches she proposed and
 *    her reports, oldest first. The launch card, when she proposes starting a task (`LucyLaunchCard.tsx`),
 *    is the last thing in it;
 *  - the composer: the Talk button and the text box for typing to her (`LucyTypedInput.tsx`).
 *
 * A "Talk" button beside the text box switches on hands-free conversation with Lucy
 * (`lucy-live/useLucyLive.ts`): she listens through the microphone, answers out loud
 * and can be interrupted by speaking over her. It lives in this component, not in the
 * 3D view, so it keeps running while the panel is minimised, and it is never saved:
 * every page load starts with the microphone closed. A keyboard shortcut (Alt+Shift+M by
 * default, `lucy_talk_toggle`) does the same from anywhere, and while Talk is on the
 * minimised bubble carries a small microphone button that switches it off in one click.
 *
 * While minimised, the bubble's badge counts the waiting questions and findings. What she says and what is
 * typed is still recorded into the thread (`useThreadSync.ts`), so it is there when the panel is opened.
 *
 * When a task has waited on a permission prompt for a minute, the server sends a card with the
 * command and Approve once / Deny (`LucyPermissionCard.tsx`), and Lucy says one sentence about it
 * (issue #3932). The sentence is spoken from here, so with the panel off nothing is said.
 *
 * She writes first and speaks second. When the panel is first shown, and when the operator comes back after
 * ten minutes away to changed work, she writes a short briefing in the thread (`useLucyBriefing.ts`). When a
 * task she did not launch fails, goes quiet or wants a review, she writes one line (`useLucySays.ts`). Neither
 * is spoken. And when a question or a permission notice cannot be spoken because no clip could be fetched,
 * the words are written in the thread instead of being lost (`unspoken-words.ts`).
 *
 * This file and everything it imports (three.js, the avatar file) is loaded
 * only when the operator has switched the panel on — see the lazy import in
 * App.tsx and `store/avatar-panel-prefs.ts`.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, FocusEvent as ReactFocusEvent } from 'react';
import avatarUrl from './assets/lucy-bust.glb?url';
import type { AgentState } from '../../shared/protocol.js';
import { AvatarStage, type AvatarState } from './avatar-stage.js';
import { subscribeSpeechBus } from '../audio/speech-bus.js';
import { getLastClip, useClipHistory, useLastClip } from '../audio/last-clip.js';
import { replayClip, replayLastClip, stopReplay, type ReplayResult } from '../audio/clip-playback.js';
import { useSoundPreference } from '../audio/sound-preference.js';
import { track } from '../telemetry.js';
import {
  announceAsk,
  announcePermissionNotice,
  stopAllAskAnnouncements,
  stopAskAnnouncement,
  stopPermissionNotice,
} from '../audio/ask-announcement.js';
import { getLucyPermissionSnapshot, onPermissionAnnounced, onPermissionNoticeWithdrawn, useLucyPermission } from '../store/lucy-permission.js';
import type { PermissionChoiceSender } from './LucyPermissionCard.js';
import {
  askClockOffsetMs,
  getOperatorAsksSnapshot,
  onAskAnnounced,
  onAskClosed,
  useOperatorAsks,
  visibleOperatorAsks,
} from '../store/operator-asks.js';
import { askOutcome, type AskAnswerChoice } from './AskCard.js';
import { openAskLink } from './ask-links.js';
import { LucyLaunchCard } from './LucyLaunchCard.js';
import { LucyActionCard } from './LucyActionCard.js';
import { LucyTypedInput } from './LucyTypedInput.js';
import { LucyThread } from './LucyThread.js';
import { DESK_HINT_TEXT, useDeskKeyboardTriage } from './useDeskKeyboardTriage.js';
import { WaitingTray } from './WaitingTray.js';
import { useKookrStore } from '../store/useStore.js';
import { DeskFleet } from './DeskFleet.js';
import { DeskTaskInspector } from './DeskTaskInspector.js';
import { deskSummaryText, scopeDeskItemsByProject } from './desk.js';
import { buildNeedsYou, useNeedsYou } from '../store/needs-you.js';
import { BubbleDecisionCard } from './BubbleDecisionCard.js';
import { useBubbleDecision, type BubbleItem } from './bubble-decision.js';
import { ColumnResizer } from './ColumnResizer.js';
import { useClipThreadSync, useNoticeThreadSync, useTalkThreadSync } from './useThreadSync.js';
import { useLucyBriefing } from './useLucyBriefing.js';
import { useServerThread } from './useServerThread.js';
import { useLucySaysThreadSync } from './useLucySays.js';
import { announceOrWrite, writtenAsk, writtenPermissionNotice } from './unspoken-words.js';
import { useLucyConversation } from '../store/lucy-conversation.js';
import { SOUND_OFF_REASON, useLucyLive } from '../lucy-live/useLucyLive.js';
import type { LucyLiveState } from '../../shared/contracts/lucy-live.js';
import { formatShortcutBinding, matchesShortcutBinding, type ShortcutBinding } from '../../shared/contracts/shortcut-bindings.js';
import {
  avatarColumnLayout,
  avatarThreadIsCentred,
  clampAvatarColumnWidth,
  leaveAvatarRoomToShowTask,
  setAvatarRoom,
  openLucyOnWaiting,
  setAvatarPageCovered,
  updateAvatarPanelPrefs,
  useAvatarPanelPrefs,
  useAvatarRoom,
} from '../store/avatar-panel-prefs.js';

const NAME = 'Lucy';
const STATE_LABEL: Record<AvatarState, string> = {
  idle: 'ready',
  thinking: 'preparing',
  speaking: 'speaking',
};
/** What the state label says while hands-free is on, from what the server reports Lucy is doing. */
const LIVE_STATE_LABEL: Record<LucyLiveState, string> = {
  idle: 'listening',
  listening: 'listening',
  transcribing: 'listening',
  thinking: 'thinking',
  speaking: 'speaking',
};
/** The Talk button's accessible name; constant, because `aria-pressed` carries on/off. */
const TALK_LABEL = `Talk to ${NAME} hands-free`;
const TALK_STOP_LABEL = 'Stop hands-free';
/** What the Talk button shows when it cannot be used; why is in its tooltip. */
const TALK_UNAVAILABLE_TEXT = 'Talk is not set up';
/** Announced when hands-free starts listening and when it is switched off. */
const TALK_ON_NOTICE = 'Hands-free on, listening';
const TALK_OFF_NOTICE = 'Hands-free off';
const TALK_REASON_ID = 'avatar-talk-reason';
const REPLAY_LABEL = 'Replay last message';
/** The one button that gives her the whole window and brings the dashboard back; what it says is its name. */
const ROOM_ENTER_LABEL = 'Desk';
const ROOM_LEAVE_LABEL = 'Back to dashboard';
const ROOM_ENTER_TITLE = `Give ${NAME} the whole window`;
/** What the panel is called as a region of the page, in the column and in the room. */
const COLUMN_REGION_LABEL = `${NAME} avatar`;
const ROOM_REGION_LABEL = `${NAME}\u2019s desk`;
/** Re-render the "N min ago" labels this often while the thread is on screen. */
const RELATIVE_TIME_REFRESH_MS = 30_000;

/** Shown in the status region when a replay could not start; the three other results need no message. */
const REPLAY_MUTED_TITLE = 'Sound is off in Settings';

const REPLAY_NOTICE: Partial<Record<ReplayResult, string>> = {
  muted: 'Sound is off in Settings, so the message was not replayed.',
  blocked: 'Your browser blocked audio. Press Replay again to allow it.',
  error: 'The message could not be played again.',
};

function trackPanelAction(action: 'minimize' | 'restore' | 'replay', replayedClipId?: string): void {
  const clipId = replayedClipId ?? getLastClip()?.clipId;
  track({ type: 'lucy_panel_action', action, ...(clipId ? { clipId } : {}) });
}

/** What the log says about the card the bubble grows into a decision (`lucy_panel_action`). */
type BubbleCardAction = 'bubble_card_shown' | 'bubble_card_answered' | 'bubble_card_dismissed' | 'bubble_card_opened';
function trackBubbleCard(action: BubbleCardAction): void {
  track({ type: 'lucy_panel_action', action });
}

/** The question on the card, cut for a screen reader's one announcement. */
function announcedText(item: BubbleItem): string {
  if (item.kind === 'permission') return `${item.card.taskName ?? 'A task'} is waiting for your permission to use ${item.card.toolName}. The buttons are on the card beside Lucy.`;
  const flat = item.ask.question.replace(/\s+/g, ' ').trim();
  const question = flat.length > 140 ? `${flat.slice(0, 139).trimEnd()}…` : flat;
  return `${item.ask.system ? 'Kookr' : (item.ask.taskName ?? 'A task')} asks: ${question} The answers are on the card beside Lucy.`;
}

/** The name of the CSS custom property on the page's root element that tells the dashboard how much room the open column takes. */
export const COLUMN_WIDTH_PROPERTY = '--lucy-column-width';

/** On the desk's own element: how wide one side column (Decisions, Fleet) is, for the stylesheet's grid. */
const SIDE_WIDTH_PROPERTY = '--lucy-desk-side-width';
/** On the page's root element while the desk is shown: how far from the left its conversation column starts, how tall its composer is. */
const DESK_ATTRIBUTE = 'data-lucy-desk';
const DESK_LEFT_PROPERTY = '--lucy-desk-left';
const DESK_COMPOSER_PROPERTY = '--lucy-desk-composer-height';
const NO_AGENTS: readonly AgentState[] = [];

export interface AvatarDockProps {
  /** How many tasks are waiting for the operator; shown as a badge on the bubble. */
  attentionCount: number;
  /** Everything waiting on the operator (findings, questions, permission prompts), from `buildNeedsYou`; the badge shows it. */
  needsYouCount?: number;
  /** Of {@link needsYouCount}, the permission prompts, so the bubble's label and card can name them. */
  permissionCount?: number;
  /**
   * Send the operator's answer to a `kookr ask` question over the dashboard socket.
   * Returns false when it could not be sent (not connected). Without it the cards are
   * still shown, and an answer reports "not connected".
   */
  onAnswerAsk?: (askId: string, choice: AskAnswerChoice) => boolean;
  /**
   * Select a task in the dashboard: the "Open task" button on a question card, and "show me the task"
   * by voice. Returns false when the task cannot be shown. Without it there is no "Open task" button.
   */
  onOpenTask?: (taskId: string) => boolean;
  /**
   * Send Approve once / Deny from a permission card (the dashboard's `permissionChoice` message).
   * Returns false when it could not be sent. Without it the cards show no buttons that work.
   */
  onPermissionChoice?: PermissionChoiceSender;
  /**
   * The key that switches Talk on or off from anywhere in the dashboard, text boxes included (it is not
   * dictation's key). Without it there is no shortcut.
   */
  talkShortcut?: ShortcutBinding;
  /**
   * The key that gives her the whole window ("Lucy's room") or brings the dashboard back, from anywhere, text
   * boxes included. With the panel minimised it opens her in the room. Without it there is no shortcut.
   */
  roomShortcut?: ShortcutBinding;
  /** True while a dialog that swallows the dashboard's shortcuts is open: the Talk and room shortcuts then do nothing. */
  shortcutsBlocked?: boolean;
  /**
   * True while a dialog is open over the page (Diagnostics, the command palette, Settings, a dialog of a dashboard
   * component). When the last one closes while she covers the page and focus went back to the dashboard under
   * her, or nowhere, she takes it, as the room does on entering.
   */
  dialogOpen?: boolean;
  /**
   * Whether a dashboard component has a dialog of its own open right now. Her room is not entered while one is:
   * the dialog is painted above her and is not hers to close.
   */
  dashboardDialogOpen?: () => boolean;
  /**
   * The dashboard's agent buckets, for the desk (Lucy's room): `findings` are the tasks that need the operator,
   * `running` its "Working" bucket, `completed` its finished one, newest first. Passed through as they are, so
   * the desk and the dashboard cannot disagree. Without them the desk's Fleet column is empty.
   */
  findings?: readonly AgentState[];
  running?: readonly AgentState[];
  completed?: readonly AgentState[];
  /** Active dashboard project filter, when one is selected; scopes Lucy's Desk and shows a clear-filter chip. */
  selectedProject?: string | null;
  /** Human-readable name for {@link selectedProject}, falling back to the raw project id. */
  selectedProjectLabel?: string;
  /** Clears the active dashboard project filter from Lucy's Desk header ("Show all projects"). */
  onClearProjectFilter?: () => void;
}

/** A dialog, live and holding the keyboard: focus in it is never taken away from the operator. */
const DIALOG_SELECTOR = '.dialog-overlay, [aria-modal="true"]';

/** Whether keyboard focus is on something of the page under her: not nowhere, not in her dock, not in a dialog. */
function focusIsInPage(dock: HTMLElement | null): boolean {
  const active = document.activeElement;
  return active !== null && active !== document.body && !dock?.contains(active) && !active.closest(DIALOG_SELECTOR);
}

const REPLAY_DESCRIPTION_ID = 'avatar-replay-description';
/** Why the per-message Replay buttons are unavailable; they point at this text while they are. */
const REPLAY_REASON_ID = 'avatar-replay-reason';

/** True when the browser would draw a focus ring, i.e. focus came from the keyboard; true when it cannot tell. */
function matchesFocusVisible(element: HTMLElement): boolean {
  try {
    return element.matches(':focus-visible');
  } catch {
    return true;
  }
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const findingsText = (n: number): string => `${plural(n, 'finding needs', 'findings need')} your attention`;
const unheardText = (n: number): string => plural(n, 'unheard message', 'unheard messages');
const questionsText = (n: number): string => `${plural(n, 'question is', 'questions are')} waiting for your answer`;
const opinionsText = (n: number): string => `${plural(n, 'opinion', 'opinions')} wanted`;

/**
 * What a screen reader hears after the header Replay button's name. That button replays only the newest
 * message, so its marker is about that one message and always reads "Unheard message" (singular), however
 * many older messages are still unheard; the count belongs to the bubble.
 */
function replayDescriptionText(newestUnheard: boolean, unavailable: string | null): string {
  return [newestUnheard ? 'Unheard message' : null, unavailable].filter(Boolean).join('. ');
}

export function AvatarDock({
  attentionCount,
  needsYouCount,
  permissionCount = 0,
  onAnswerAsk,
  onOpenTask,
  onPermissionChoice,
  talkShortcut,
  roomShortcut,
  shortcutsBlocked = false,
  dialogOpen = false,
  dashboardDialogOpen,
  findings = NO_AGENTS,
  running = NO_AGENTS,
  completed = NO_AGENTS,
  selectedProject = null,
  selectedProjectLabel,
  onClearProjectFilter,
}: AvatarDockProps) {
  const prefs = useAvatarPanelPrefs();
  // "Lucy's room": she has the whole window, in this browser tab only.
  const room = useAvatarRoom();
  // In the room she is open whatever the "minimised" choice says: that choice is shared by every tab (the
  // dashboard in another window may keep her as a bubble), the room belongs to this one.
  const minimized = prefs.minimized && !room;
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  // The width while the left edge is being dragged; saved only when the drag ends.
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [state, setState] = useState<AvatarState>('idle');
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [still, setStill] = useState<string | null>(null);
  const [replayPending, setReplayPending] = useState(false);
  const [replayNotice, setReplayNotice] = useState<string | null>(null);
  // Why a press on the unavailable Replay button did nothing; cleared as soon as that reason changes or goes away.
  const [unavailableNotice, setUnavailableNotice] = useState<string | null>(null);
  // Bumped on every press of the unavailable button so the live region speaks the same text again.
  const [unavailableNoticeSeq, setUnavailableNoticeSeq] = useState(0);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  // Escape closes the card; it stays closed until the pointer or focus arrives again.
  const [cardDismissed, setCardDismissed] = useState(false);
  const lastClip = useLastClip();
  const clips = useClipHistory();
  const entries = useLucyConversation();
  const sound = useSoundPreference();
  // "Open task" from a card or by voice. The room covers the dashboard, so a task that was selected from
  // inside it is shown by leaving the room: the task is then on screen with her column beside it.
  const openTask = useMemo(() => {
    if (!onOpenTask) return undefined;
    return (taskId: string): boolean => {
      const opened = onOpenTask(taskId);
      if (opened) leaveAvatarRoomToShowTask();
      return opened;
    };
  }, [onOpenTask]);
  // The desk's Fleet rows and "Inspect" on a finding open the task in a slide-over inside the desk (issue #4362), so
  // Decisions and Fleet stay on screen. A task the dashboard no longer holds falls back to `openTask`.
  const [inspectedTaskId, setInspectedTaskId] = useState<string | null>(null);
  const inspectorOpener = useRef<HTMLElement | null>(null);
  const inspectTask = useCallback((taskId: string): boolean => {
    if (!useKookrStore.getState().agents.some((agent) => agent.taskId === taskId)) return openTask ? openTask(taskId) : false;
    const active = document.activeElement;
    inspectorOpener.current = active instanceof HTMLElement && active !== document.body ? active : null;
    setInspectedTaskId(taskId);
    return true;
  }, [openTask]);
  const closeInspector = useCallback(() => {
    setInspectedTaskId(null);
    const opener = inspectorOpener.current;
    inspectorOpener.current = null;
    // The opener can be gone (its task finished and moved lists, or its finding was resolved): the dock is the fallback.
    if (opener?.isConnected) opener.focus();
    else dockRef.current?.focus();
  }, []);
  const live = useLucyLive({
    // "Show me the mockups" / "open the task" while a question is waiting (the server picks the target).
    onOpen: (target) => {
      if (target.kind === 'link') return openAskLink(target.url);
      return openTask?.(target.taskId) ? 'opened' : 'unavailable';
    },
  });
  const operatorAsks = useOperatorAsks();
  const lucyPermission = useLucyPermission();
  const allAgents = useKookrStore((s) => s.agents);
  // What waits on the operator across the dashboard's passed-in findings,
  // scoped to `selectedProject` whenever a project filter is active so asks
  // and permission cards match the filtered findings outside the Desk too.
  const globalNeedsYou = useNeedsYou(findings, { selectedProject, agents: allAgents });
  // Why a press on the unavailable Talk button did nothing, for people who cannot see its tooltip.
  const [talkNotice, setTalkNotice] = useState<string | null>(null);
  // Bumped on every press of the unavailable Talk button so the announcement is spoken again.
  const [talkNoticeSeq, setTalkNoticeSeq] = useState(0);
  // The operator's latest FINAL transcript, as a new entry each time one becomes final, so a screen
  // reader announces it once. Drafts change under the reader and are not announced. Lucy's own words are
  // never announced: she is already speaking them, and a second voice would overlap hers and reach the open microphone.
  const [heardFinal, setHeardFinal] = useState<{ seq: number; text: string } | null>(null);
  // What a screen reader is told about questions from tasks: that one arrived (Lucy speaks the question
  // itself, so only a short notice) and how one ended (which she does not say). A new entry per event.
  const [askNotice, setAskNotice] = useState<{ seq: number; text: string } | null>(null);
  // That hands-free just started listening or was switched off. The shortcut can do either with focus
  // elsewhere (also while minimised), so nothing else tells a screen reader. A new entry per change.
  const [talkStateNotice, setTalkStateNotice] = useState<{ seq: number; text: string } | null>(null);

  const viewRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<AvatarStage | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const stateRef = useRef<AvatarState>('idle');
  const minimiseButtonRef = useRef<HTMLButtonElement | null>(null);
  const roomButtonRef = useRef<HTMLButtonElement | null>(null);
  const talkFocusedRef = useRef(false);
  const bubbleStopFocusedRef = useRef(false);
  const dockRef = useRef<HTMLElement | null>(null);
  const decisionCardRef = useRef<HTMLDivElement | null>(null);
  const bubbleRef = useRef<HTMLButtonElement | null>(null);
  // Set when the operator minimises or reopens, so keyboard focus can follow to the control that replaced the one they used.
  const restoreFocusRef = useRef(false);

  // Where focus was when the window was last resized, read before React re-renders anything. At 768 px the
  // dashboard swaps its desktop panes for its mobile ones (App.tsx) in the same commit that brings up her sheet,
  // so by the time the sheet is on screen the element that had focus is gone and focus is on the page itself.
  const resizeFocusRef = useRef(false);
  // A narrow window gets the full-width sheet, a wider one the column beside the page.
  useEffect(() => {
    const onResize = (): void => {
      resizeFocusRef.current = focusIsInPage(dockRef.current);
      setViewportWidth(window.innerWidth);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  // Where it sits for this window: the whole window (her room), beside the page, floating over it, or a
  // full-width sheet (see `avatarColumnLayout`).
  const layout = avatarColumnLayout(viewportWidth, prefs.width, room);
  const inRoom = layout.mode === 'room';
  // Leaving the room, by any way, also closes the inspector.
  useEffect(() => { if (!inRoom) setInspectedTaskId(null); }, [inRoom]);
  // The room's side rail (her 3D view above what waits on the operator), from 1100 px; narrower it is one column.
  const rail = layout.mode === 'room' && layout.rail;
  // Keyboard triage in the two-column desk (J/K cursor, decision keys); off while a dialog's shortcuts are blocked.
  useDeskKeyboardTriage(rail && !shortcutsBlocked, dockRef);
  const sheet = layout.mode === 'sheet';
  const docked = layout.mode === 'docked';
  const columnWidth = dragWidth === null ? layout.width : clampAvatarColumnWidth(dragWidth, layout.maxWidth);
  // Wide enough for the conversation to be a centred reading column (styles.css keeps it centred over the
  // composer then, whether or not it scrolls). A column of the usual width is not, and is laid out as before.
  const centredThread = avatarThreadIsCentred(layout.mode === 'room' ? layout : { ...layout, width: columnWidth });
  // For the short animation of the switch (styles.css): which way it went. Nothing is set until the operator
  // switches, so a page that loads in the room, or never enters it, animates nothing. Kept in a ref and read
  // while rendering, so the very first frame of the new layout already carries it.
  const roomSwitchRef = useRef<{ room: boolean; switched: boolean }>({ room, switched: false });
  if (roomSwitchRef.current.room !== room) roomSwitchRef.current = { room, switched: true };
  // As the bubble there is nothing to animate, and the switch is over: opening her again later is not one.
  if (minimized) roomSwitchRef.current.switched = false;
  const roomSwitch = roomSwitchRef.current.switched ? (room ? 'enter' : 'leave') : undefined;

  // While the column is docked beside the page, tell the page how much room it takes: the dashboard and the
  // overlays at the right edge stop short of it (`--lucy-column-width` in styles.css). Gone again when the
  // column is minimised, floats over the page or is a sheet, switched off or unmounted, so the page has its full width back.
  // In her room it is not set either: the room covers the page instead of taking room from it.
  useLayoutEffect(() => {
    if (minimized || !docked) return undefined;
    const root = document.documentElement;
    root.style.setProperty(COLUMN_WIDTH_PROPERTY, `${columnWidth}px`);
    return () => {
      root.style.removeProperty(COLUMN_WIDTH_PROPERTY);
    };
  }, [minimized, docked, columnWidth]);

  // While the desk is shown, tell the page where the conversation column is, so the dashboard's toasts can sit
  // above its composer instead of on a card or on her 3D view (`.toasts-in-desk` in styles.css).
  const deskLeft = layout.mode === 'room' ? layout.railWidth : 0;
  useLayoutEffect(() => {
    if (!inRoom) return undefined;
    const root = document.documentElement;
    root.setAttribute(DESK_ATTRIBUTE, '');
    root.style.setProperty(DESK_LEFT_PROPERTY, `${deskLeft}px`);
    const composer = dockRef.current?.querySelector<HTMLElement>('.avatar-composer') ?? null;
    const measure = (): void => {
      if (composer) root.style.setProperty(DESK_COMPOSER_PROPERTY, `${composer.offsetHeight}px`);
    };
    measure();
    const observer = composer && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    if (composer) observer?.observe(composer);
    return () => {
      observer?.disconnect();
      root.removeAttribute(DESK_ATTRIBUTE);
      root.style.removeProperty(DESK_LEFT_PROPERTY);
      root.style.removeProperty(DESK_COMPOSER_PROPERTY);
    };
  }, [inRoom, deskLeft]);

  // Follow Kookr's speech playback.
  useEffect(() => {
    return subscribeSpeechBus((event) => {
      if (event.type === 'generating') {
        stateRef.current = 'thinking';
        analyserRef.current = null;
        setReplayNotice(null);
      } else if (event.type === 'playing') {
        stateRef.current = 'speaking';
        setReplayNotice(null);
        analyserRef.current = event.analyser;
      } else {
        stateRef.current = 'idle';
        analyserRef.current = null;
      }
      setState(stateRef.current);
      stageRef.current?.setState(stateRef.current);
      stageRef.current?.setAnalyser(analyserRef.current);
    });
  }, []);

  // Keep the "N min ago" labels current while the thread is on screen: one timer, gone when the panel
  // is minimised, closed or there is nothing to date.
  const [now, setNow] = useState(() => Date.now());
  const threadHasClips = entries.some((entry) => entry.kind === 'clip');
  // Questions are kept current while minimised too: the bubble's badge counts the ones still waiting.
  const listVisible = (!minimized && (clips.length > 0 || threadHasClips)) || operatorAsks.asks.length > 0;
  useEffect(() => {
    if (!listVisible) return undefined;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), RELATIVE_TIME_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [listVisible]);

  // A task just asked a question: Lucy says it, once. Only while this panel exists, so with the avatar
  // panel switched off nothing is spoken (the question is still on Telegram). If it is answered,
  // withdrawn or expires while she is reading it out, she stops.
  useEffect(() => {
    const notice = (text: string): void => setAskNotice((previous) => ({ seq: (previous?.seq ?? 0) + 1, text }));
    const offAnnounced = onAskAnnounced((ask) => {
      notice(ask.taskName ? `New question from ${ask.taskName}.` : 'New question from a task.');
      // No clip could be fetched (no speech service, or it failed): her words are written in the thread instead.
      void announceOrWrite(
        (options) => announceAsk(ask.id, options),
        () => writtenAsk(ask, getOperatorAsksSnapshot().asks),
      );
    });
    const offClosed = onAskClosed((ask) => {
      notice(`${askOutcome(ask).text}. Question: ${ask.question}`);
      stopAskAnnouncement(ask.id);
    });
    // A task has waited on a permission prompt (issue #3932): the same rules, and she stops once every
    // prompt the sentence is about has been answered.
    const offPermission = onPermissionAnnounced((announcement) => {
      notice(announcement.promptIds.length === 1 ? 'A task is waiting for your permission.' : 'Tasks are waiting for your permission.');
      void announceOrWrite(
        (options) => announcePermissionNotice(announcement.noticeId, options),
        () => writtenPermissionNotice(announcement, getLucyPermissionSnapshot().cards),
      );
    });
    const offWithdrawn = onPermissionNoticeWithdrawn((noticeId) => stopPermissionNotice(noticeId));
    return () => {
      offAnnounced();
      offClosed();
      offPermission();
      offWithdrawn();
      // The panel is going away (switched off): a clip still being fetched must not be played afterwards.
      stopAllAskAnnouncements();
    };
  }, []);

  const deskNowMs = now + askClockOffsetMs();
  const allVisibleAsks = visibleOperatorAsks(operatorAsks.asks, deskNowMs);
  const projectScopeActive = selectedProject !== null;
  const scopeActive = inRoom && projectScopeActive;
  const deskScope = useMemo(
    () => scopeDeskItemsByProject(
      projectScopeActive ? selectedProject : null,
      allAgents,
      allVisibleAsks,
      lucyPermission.cards,
      deskNowMs,
    ),
    [projectScopeActive, selectedProject, allAgents, allVisibleAsks, lucyPermission.cards, deskNowMs],
  );
  const asks = projectScopeActive ? deskScope.asks : allVisibleAsks;
  const scopedAllAsks = useMemo(
    () => (projectScopeActive
      ? scopeDeskItemsByProject(selectedProject, allAgents, operatorAsks.asks, [], deskNowMs).asks
      : operatorAsks.asks),
    [projectScopeActive, selectedProject, allAgents, operatorAsks.asks, deskNowMs],
  );
  const needsYouList = useMemo(
    () => (projectScopeActive
      ? buildNeedsYou({
          findings,
          asks: deskScope.asks,
          permissionCards: deskScope.permissionCards,
          nowMs: deskNowMs,
        })
      : globalNeedsYou),
    [projectScopeActive, findings, deskScope.asks, deskScope.permissionCards, deskNowMs, globalNeedsYou],
  );
  const needsTaskIds = useMemo(
    () => needsYouList.items.flatMap((item) => (item.taskId ? [item.taskId] : [])),
    [needsYouList],
  );
  // Questions a task may still be waiting for, and opinion requests from tasks that have ended (they block nothing,
  // so they are not "questions for you" and add nothing to the badge).
  const pendingAskCount = asks.reduce((n, ask) => (ask.state === 'pending' && ask.taskEnded !== true ? n + 1 : n), 0);
  const opinionCount = asks.reduce((n, ask) => (ask.state === 'pending' && ask.taskEnded === true ? n + 1 : n), 0);

  // The card the minimised bubble grows into when a question or a permission prompt waits (`bubble-decision.ts`).
  // It is announced through the status region below, never by moving focus.
  // A modal dialog open over the page (App's modals, or a dashboard component's own): no card over it. The
  // component dialogs are not state the dock sees, so the page is asked at every render, and watched for one
  // opening or closing while minimised (the render that follows then reads the answer): this is how a card
  // that was held back for a dialog appears when the dialog closes.
  const [, setDialogWatch] = useState(0);
  const decisionBlocked = dialogOpen || (minimized && (dashboardDialogOpen?.() ?? false));
  const blockedRef = useRef(decisionBlocked);
  blockedRef.current = decisionBlocked;
  useEffect(() => {
    if (!minimized || !dashboardDialogOpen || typeof MutationObserver === 'undefined') return undefined;
    const observer = new MutationObserver(() => {
      if ((dialogOpen || dashboardDialogOpen()) !== blockedRef.current) setDialogWatch((n) => n + 1);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [minimized, dialogOpen, dashboardDialogOpen]);
  const decision = useBubbleDecision({
    minimized,
    asks: scopedAllAsks,
    ...(projectScopeActive ? { permissionCards: deskScope.permissionCards } : {}),
    blocked: decisionBlocked,
    onShown: (item) => {
      trackBubbleCard('bubble_card_shown');
      setAskNotice((previous) => ({ seq: (previous?.seq ?? 0) + 1, text: announcedText(item) }));
    },
  });

  // A replay must not keep talking after the panel is gone.
  useEffect(() => () => stopReplay('user_stop'), []);

  // The 3D view exists only while the panel is open. Entering or leaving the room does not rebuild it: its
  // element keeps its place in the tree and only its size changes, which the stage follows by itself.
  useLayoutEffect(() => {
    if (minimized) return undefined;
    const container = viewRef.current;
    if (!container) return undefined;
    setLoaded(false);
    setError(null);
    const stage = new AvatarStage({
      container,
      modelUrl: avatarUrl,
      onReady: () => setLoaded(true),
      onError: (reason) => setError(reason),
    });
    stage.setState(stateRef.current);
    stage.setAnalyser(analyserRef.current);
    stageRef.current = stage;
    return () => {
      const image = stage.snapshot();
      if (image) setStill(image);
      stage.dispose();
      if (stageRef.current === stage) stageRef.current = null;
    };
  }, [minimized]);

  const minimise = useCallback(() => {
    const image = stageRef.current?.snapshot();
    if (image) setStill(image);
    restoreFocusRef.current = true;
    trackPanelAction('minimize');
    updateAvatarPanelPrefs({ minimized: true });
  }, []);
  const open = useCallback(() => {
    restoreFocusRef.current = true;
    trackPanelAction('restore');
    updateAvatarPanelPrefs({ minimized: false });
  }, []);

  // The bubble that was hovered or focused is unmounted when the panel opens, so it never reports the pointer
  // leaving; forget those flags on every switch. Declared before the focus hand-over below, which may focus the bubble.
  useEffect(() => {
    setHovered(false);
    setFocused(false);
    setCardDismissed(false);
  }, [minimized]);

  // Minimising swaps the column for the bubble (and back), which unmounts the button that had focus.
  // Move focus to its counterpart so a keyboard user is not sent back to the top of the page.
  useEffect(() => {
    if (!restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    // A press on a dashboard row has already put focus on the waiting strip (its effect runs first): keep it there.
    const placed = document.activeElement;
    if (!minimized && placed && placed !== dockRef.current && dockRef.current?.contains(placed)) return;
    (minimized ? bubbleRef.current : minimiseButtonRef.current)?.focus();
  }, [minimized]);

  // Her room. Entering it covers the dashboard, so keyboard focus goes to the text box: that is what the room
  // is for. Leaving it, focus goes back to the button that opens it (the bubble, when she was minimised
  // before), unless the operator is in the middle of typing to her: the text box is the same one in the
  // column, and what is typed in it stays.
  const wasRoomRef = useRef(false);
  useEffect(() => {
    const was = wasRoomRef.current;
    wasRoomRef.current = room;
    if (room === was) return;
    // Talk moved between the composer and the header, as a new button: the old one can no longer hold focus.
    talkFocusedRef.current = false;
    // A dialog (the command palette, Settings) is open and holds focus: do not pull it out from under the operator.
    if (document.activeElement?.closest('.dialog-overlay')) return;
    const composer = dockRef.current?.querySelector<HTMLTextAreaElement>('.avatar-typed textarea') ?? null;
    if (room) {
      (composer ?? dockRef.current)?.focus();
      return;
    }
    if (composer !== null && document.activeElement === composer) return;
    // Back to the button that opens the room; the full-width sheet has none, so the minimise button, then the dock.
    (prefs.minimized ? bubbleRef.current : (roomButtonRef.current ?? minimiseButtonRef.current ?? dockRef.current))?.focus();
    // Only a change of `room` moves focus; `prefs.minimized` is read as it is at that moment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room]);
  // Tell the dashboard when she covers all of it (the room, or the full-width sheet while open), so it goes inert.
  const coversPage = inRoom || (sheet && !minimized);
  // While she covers the page, focus left in the dashboard under her (or dropped to the page when a dialog over
  // her closed) goes to her text box, else the dock. Not when it is in the dock already, or in a live dialog.
  const takeFocusFromPage = (): void => {
    const dock = dockRef.current;
    const active = document.activeElement;
    if (!dock || (active && (dock.contains(active) || active.closest(DIALOG_SELECTOR)))) return;
    (dock.querySelector<HTMLTextAreaElement>('.avatar-typed textarea') ?? dock).focus();
  };
  // Read before the dashboard goes inert: was focus on something in it, now or when the resize that brought her
  // up began? Only then is it moved, so a page that loads with the sheet open (a phone) does not pop the
  // on-screen keyboard by itself.
  const focusInPageRef = useRef(false);
  useLayoutEffect(() => {
    if (!coversPage) return undefined;
    focusInPageRef.current = focusIsInPage(dockRef.current) || resizeFocusRef.current;
    resizeFocusRef.current = false;
    setAvatarPageCovered(true);
    return () => setAvatarPageCovered(false);
  }, [coversPage]);
  // She just came to cover the page: entering the room (which already moved focus, above), or a resize or a
  // reopen that brought up the full-width sheet.
  useEffect(() => {
    if (!coversPage || !focusInPageRef.current) return;
    focusInPageRef.current = false;
    takeFocusFromPage();
    // Only the start of the cover moves focus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coversPage]);
  // The last dialog over the page closed while she covers it. It sends focus back where it came from, which may
  // be in the inert dashboard (Diagnostics opened from its top bar, a Share dialog the sheet came up under).
  const wasDialogOpenRef = useRef(dialogOpen);
  useEffect(() => {
    const was = wasDialogOpenRef.current;
    wasDialogOpenRef.current = dialogOpen;
    if (was && !dialogOpen && coversPage) takeFocusFromPage();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dialogOpen]);
  // A dialog of a dashboard component is open (Share task, a confirm): it is painted above her and must stay
  // usable, so the room is not entered under it. Leaving the room is always allowed.
  const toggleRoom = useCallback(() => {
    if (!room && dashboardDialogOpen?.()) return;
    setAvatarRoom(!room);
  }, [room, dashboardDialogOpen]);

  // Hands-free is on and connected: the label and hint follow what the server says Lucy is doing.
  const liveReady = live.status === 'ready';
  // The Talk button is shown when it works, and when we can say why it does not (sound off, or the server's reason).
  // If the server could not be asked, or said "no" without a reason, there is nothing useful to say, so it stays hidden.
  const serverReason = live.serverStatus && !live.serverStatus.available ? (live.serverStatus.reason ?? null) : null;
  const talkUnavailable = live.enabled ? null : !sound.enabled ? SOUND_OFF_REASON : serverReason;
  const talkVisible = live.enabled || live.status !== 'off' || live.serverStatus?.available === true || serverReason !== null;
  useEffect(() => {
    setTalkNotice(null);
  }, [talkUnavailable]);
  const onTalk = (): void => {
    if (talkUnavailable) {
      setTalkNotice(talkUnavailable);
      setTalkNoticeSeq((n) => n + 1);
      return;
    }
    setTalkNotice(null);
    live.setEnabled(!live.enabled);
  };
  const talkShortcutHint = talkShortcut ? ` (${formatShortcutBinding(talkShortcut)})` : '';
  // The keyboard shortcut presses the Talk button, also while it is not on screen (panel minimised).
  // Kept in a ref so the key listener below is added once, not on every render.
  const talkShortcutRef = useRef<() => void>(() => {});
  talkShortcutRef.current = () => {
    // Hidden button: the server could not be asked, so there is nothing to switch on and no reason to give.
    if (!talkVisible) return;
    if (talkShortcut) track({ type: 'shortcut_used', key: formatShortcutBinding(talkShortcut), action: 'lucy_talk_toggle', context: 'global' });
    if (talkUnavailable && minimized) {
      // The reason is only shown in the open panel, so open it; focus moves only if it was on the bubble.
      restoreFocusRef.current = document.activeElement === bubbleRef.current;
      trackPanelAction('restore');
      updateAvatarPanelPrefs({ minimized: false });
    }
    onTalk();
  };
  useEffect(() => {
    if (!talkShortcut || shortcutsBlocked) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      // A held key repeats; it must not flip the microphone on and off.
      if (event.repeat || event.isComposing || !matchesShortcutBinding(event, talkShortcut)) return;
      event.preventDefault();
      talkShortcutRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [talkShortcut, shortcutsBlocked]);
  const roomShortcutHint = roomShortcut ? ` (${formatShortcutBinding(roomShortcut)})` : '';
  // The room's shortcut presses the Desk / Back to dashboard button, also while she is minimised (it then
  // opens her in the room). In a ref for the same reason as Talk's.
  const roomShortcutRef = useRef<() => void>(() => {});
  roomShortcutRef.current = () => {
    if (roomShortcut) track({ type: 'shortcut_used', key: formatShortcutBinding(roomShortcut), action: 'lucy_room_toggle', context: 'global' });
    toggleRoom();
  };
  useEffect(() => {
    if (!roomShortcut || shortcutsBlocked) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.repeat || event.isComposing || !matchesShortcutBinding(event, roomShortcut)) return;
      event.preventDefault();
      roomShortcutRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [roomShortcut, shortcutsBlocked]);
  const liveMessage = talkNotice ?? live.errorMessage;
  // Only changes are announced, never the state the dock mounts in.
  const wasReadyRef = useRef(liveReady);
  const wasEnabledRef = useRef(live.enabled);
  useEffect(() => {
    const wasReady = wasReadyRef.current;
    const wasEnabled = wasEnabledRef.current;
    wasReadyRef.current = liveReady;
    wasEnabledRef.current = live.enabled;
    const next = (text: string): void => setTalkStateNotice((previous) => ({ seq: (previous?.seq ?? 0) + 1, text }));
    if (liveReady && !wasReady) next(TALK_ON_NOTICE);
    else if (!live.enabled && wasEnabled) next(TALK_OFF_NOTICE);
    // Switched on (now connecting) or reconnecting: the old notice no longer holds; "Connecting\u2026" takes over.
    else if (liveReady !== wasReady || live.enabled !== wasEnabled) setTalkStateNotice(null);
  }, [liveReady, live.enabled]);
  useEffect(() => {
    if (!live.enabled) setHeardFinal(null);
    else if (live.operatorFinal && live.operatorText) setHeardFinal((previous) => ({ seq: (previous?.seq ?? 0) + 1, text: live.operatorText }));
  }, [live.enabled, live.operatorFinal, live.operatorText]);
  // Everything said is recorded into the thread from here, which stays mounted while the panel is minimised.
  // A device with no conversation of its own shows the one the server remembers (issue #4394).
  useServerThread();
  useTalkThreadSync(live);
  useClipThreadSync(clips);
  useNoticeThreadSync(liveMessage, talkNoticeSeq);
  // She writes first: a briefing when the panel is first shown, and when the operator comes back to changed work.
  useLucyBriefing({ shown: !minimized });
  // A word about a task she did not launch (it failed, went quiet, wants a review): written, not spoken.
  useLucySaysThreadSync();
  // If the Talk button disappears while it has focus, keyboard focus would fall to the page; keep it in the dock.
  useLayoutEffect(() => {
    if (!talkVisible && talkFocusedRef.current) {
      talkFocusedRef.current = false;
      dockRef.current?.focus();
    }
  }, [talkVisible]);
  // The bubble's stop button disappears once Talk is off; if it had focus, hand it to the bubble.
  useLayoutEffect(() => {
    if (!live.enabled && bubbleStopFocusedRef.current) {
      bubbleStopFocusedRef.current = false;
      bubbleRef.current?.focus();
    }
  }, [live.enabled]);
  const liveStateLabel = liveReady ? LIVE_STATE_LABEL[live.lucyState] : live.status === 'connecting' ? 'connecting' : null;
  // Spoken by the always-present announcement region below (a live region must exist before its text does).
  const connectingNotice = live.status === 'connecting' ? 'Connecting…' : null;
  const announcement = liveMessage ?? connectingNotice;
  // An error, a reason or "Connecting…" replaces the on/off notice for good: kept, it would come back as a
  // new element when that message clears and be read a second time.
  useEffect(() => {
    if (announcement) setTalkStateNotice(null);
  }, [announcement]);

  // Replay is unavailable (not hidden) when there is nothing to play, she is busy, or sound is off in Settings.
  const replayUnavailable = !lastClip.hasClip
    ? 'No message to replay yet'
    : state !== 'idle' || replayPending
      ? `${NAME} is busy; replay is available when she has finished`
      : !sound.enabled
        ? REPLAY_MUTED_TITLE
        : null;
  useEffect(() => {
    setUnavailableNotice(null);
  }, [replayUnavailable]);
  // `clipId` is set by a message's own Replay button; the header button replays the newest message.
  const onReplay = (clipId?: string): void => {
    if (replayUnavailable) {
      // The button stays focusable and `title` does not reach keyboard or touch users, so say it in the live region.
      // The longer muted wording only when sound-off is the real reason; "nothing to replay" and "busy" are not.
      setUnavailableNotice(replayUnavailable === REPLAY_MUTED_TITLE ? (REPLAY_NOTICE.muted ?? replayUnavailable) : replayUnavailable);
      setUnavailableNoticeSeq((n) => n + 1);
      return;
    }
    trackPanelAction('replay', clipId);
    setReplayNotice(null);
    setReplayPending(true);
    void (clipId ? replayClip(clipId) : replayLastClip()).then((result) => {
      setReplayPending(false);
      setReplayNotice(REPLAY_NOTICE[result] ?? null);
    });
  };

  // Read by assistive technology when the Replay button gets focus: the unheard marker (a dot) and why it is unavailable.
  const statusNotice = replayNotice ?? unavailableNotice;
  const newestUnheard = clips[0]?.heard === false;
  const replayDescription = replayDescriptionText(newestUnheard, replayUnavailable);

  // The bubble's card: what the badge and the dot mean. It only repeats what the bubble's label says, so it is
  // hidden from assistive technology; keyboard users get it through focus, Escape closes it.
  const cardHasContent = attentionCount > 0 || permissionCount > 0 || lastClip.unheardCount > 0 || pendingAskCount > 0 || opinionCount > 0;
  // While the bubble has grown into a decision, the small hover card would only sit on top of it.
  const cardVisible = minimized && cardHasContent && (hovered || focused) && !cardDismissed && (decision.item === null || decisionBlocked);
  useEffect(() => {
    if (!cardVisible) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setCardDismissed(true);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [cardVisible]);

  // "Open Lucy" on the decision card (and "+N more waiting"): the column opens with the waiting strip unfolded.
  const openFromDecisionCard = (): void => {
    trackBubbleCard('bubble_card_opened');
    // Focus follows into the waiting strip (see openLucyOnWaiting); the minimise button only when nothing took it.
    restoreFocusRef.current = true;
    // The column opens on the item the card shows, not on the question that closes soonest.
    const item = decision.item;
    openLucyOnWaiting(item === null ? undefined : item.kind === 'ask' ? `question:${item.ask.id}` : `permission:${item.card.promptId}`);
  };
  const dismissDecisionCard = (): void => {
    trackBubbleCard('bubble_card_dismissed');
    // Focus inside the card goes back to the bubble, not to the top of the page.
    if (decisionCardRef.current?.contains(document.activeElement)) bubbleRef.current?.focus();
    decision.dismiss();
  };
  // The card is replaced or removed under the operator (their answer closed the question, or it ended elsewhere):
  // a control in it that had keyboard focus is gone and focus would fall to the top of the page; it goes to the
  // bubble. Only when focus was already inside the card, so this never takes focus on appearance.
  const focusInCardRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const focused = focusInCardRef.current;
    if (!focused || focused.isConnected) return;
    focusInCardRef.current = null;
    const active = document.activeElement;
    if (!active || active === document.body) bubbleRef.current?.focus();
  });
  const onBubbleEnter = (): void => {
    setHovered(true);
    setCardDismissed(false);
  };
  const onBubbleLeave = (): void => setHovered(false);
  const onBubbleFocus = (event: ReactFocusEvent<HTMLButtonElement>): void => {
    // Only keyboard focus: a mouse press that moved focus here (or the hand-over after a mouse
    // minimise) must not open the card by itself.
    if (!matchesFocusVisible(event.currentTarget)) return;
    setFocused(true);
    setCardDismissed(false);
  };
  const onBubbleBlur = (): void => setFocused(false);

  // Always present, only emptied: the Talk-unavailable reason, errors, "Connecting\u2026", hands-free on/off, the
  // operator's final words and question notices are announced from here. Each change is a new element so it is
  // spoken again. The bubble and the panel both render it last, so React keeps it as the same element across
  // minimise and restore: a region created with its text already inside is not reliably announced (#4058).
  const announcer = (
    <div className="sr-only" role="status" data-testid="avatar-live-announce">
      {announcement && <span key={`notice-${talkNoticeSeq}-${announcement}`}>{announcement}</span>}
      {/* An error or "Connecting\u2026" says more than "on" or "off", so it takes the notice's place. */}
      {talkStateNotice && !announcement && <span key={`talk-${talkStateNotice.seq}`}>{talkStateNotice.text}</span>}
      {heardFinal && <span key={`heard-${heardFinal.seq}`}>You said: {heardFinal.text}</span>}
      {askNotice && <span key={`ask-${askNotice.seq}`} data-testid="avatar-ask-announce">{askNotice.text}</span>}
    </div>
  );

  if (minimized) {
    const activity = state !== 'idle' ? `, ${STATE_LABEL[state]}` : liveReady ? ', listening' : '';
    const label = [
      `Open ${NAME}${activity}`,
      pendingAskCount > 0 ? questionsText(pendingAskCount) : null,
      opinionCount > 0 ? opinionsText(opinionCount) : null,
      permissionCount > 0 ? plural(permissionCount, 'permission prompt waiting', 'permission prompts waiting') : null,
      attentionCount > 0 ? findingsText(attentionCount) : null,
      lastClip.unheardCount > 0 ? unheardText(lastClip.unheardCount) : null,
    ]
      .filter(Boolean)
      .join('. ') + (cardHasContent ? '.' : '');
    // One number on the bubble: everything that is waiting for the operator (opinion requests block nothing and are not in it).
    const badgeCount = needsYouCount ?? attentionCount + pendingAskCount;
    const bubbleView = (
      <>
        {/* The bubble sits in the bottom-right corner (see `.avatar-bubble` in styles.css), not where a window was dragged. */}
        <button
          type="button"
          ref={bubbleRef}
          className={`avatar-bubble avatar-bubble-${state}${live.enabled ? ' avatar-bubble-live' : ''}`}
          style={{ backgroundImage: still ? `url(${still})` : undefined }}
          onClick={open}
          onMouseEnter={onBubbleEnter}
          onMouseLeave={onBubbleLeave}
          onFocus={onBubbleFocus}
          onBlur={onBubbleBlur}
          aria-label={label}
          // The card says the same on hover, so the browser's own tooltip would only get in its way.
          title={cardVisible ? undefined : label}
          data-testid="avatar-bubble"
        >
          {!still && <span className="avatar-bubble-initial" aria-hidden="true">{NAME[0]}</span>}
          {lastClip.unheard && <span className="avatar-unheard-dot avatar-bubble-unheard" data-testid="avatar-unheard-dot" aria-hidden="true" />}
          {badgeCount > 0 && (
            <span className="avatar-bubble-badge" aria-hidden="true">{badgeCount > 99 ? '99+' : badgeCount}</span>
          )}
        </button>
        {live.enabled && (
          // A sibling of the bubble, not inside it: a button cannot hold another, and a press on the bubble opens the panel.
          // It replaces the bubble's "microphone open" dot and sits where that dot was.
          <button
            type="button"
            className="avatar-bubble-stop"
            onClick={onTalk}
            onFocus={() => { bubbleStopFocusedRef.current = true; }}
            onBlur={() => { bubbleStopFocusedRef.current = false; }}
            aria-label={TALK_STOP_LABEL}
            title={`${TALK_STOP_LABEL}${talkShortcutHint}`}
            data-testid="avatar-bubble-stop"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <rect x="6" y="1.5" width="4" height="8" rx="2" />
              <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.5M5.5 14.5h5" />
              <path className="avatar-bubble-stop-slash" d="M2.5 2.5l11 11" />
            </svg>
          </button>
        )}
        {decision.item !== null && !decisionBlocked && (
          <div
            ref={decisionCardRef}
            className="lucy-bubble-card-anchor"
            onFocus={(event) => { focusInCardRef.current = event.target as HTMLElement; }}
            onBlur={(event) => { if ((event.target as HTMLElement).isConnected) focusInCardRef.current = null; }}
          >
            <BubbleDecisionCard
              decision={decision}
              {...(onAnswerAsk ? { onAnswerAsk } : {})}
              {...(onPermissionChoice ? { onPermissionChoice } : {})}
              onOpenLucy={openFromDecisionCard}
              onLater={dismissDecisionCard}
              onAnswered={() => trackBubbleCard('bubble_card_answered')}
            />
          </div>
        )}
        {cardVisible && (
          <div className="avatar-bubble-card" aria-hidden="true" data-testid="avatar-bubble-card">
            {pendingAskCount > 0 && (
              <div className="avatar-bubble-card-row" data-testid="avatar-bubble-card-asks">
                <span className="avatar-mark-diamond" />
                {plural(pendingAskCount, 'question', 'questions')} for you
              </div>
            )}
            {opinionCount > 0 && (
              <div className="avatar-bubble-card-row" data-testid="avatar-bubble-card-opinions">
                <span className="avatar-mark-ring" />
                {opinionsText(opinionCount)}
              </div>
            )}
            {permissionCount > 0 && (
              <div className="avatar-bubble-card-row" data-testid="avatar-bubble-card-permissions">
                <span className="avatar-mark-diamond" />
                {plural(permissionCount, 'permission prompt waiting', 'permission prompts waiting')}
              </div>
            )}
            {attentionCount > 0 && (
              <div className="avatar-bubble-card-row">
                <span className="avatar-mark-diamond" />
                {plural(attentionCount, 'finding needs', 'findings need')} you
              </div>
            )}
            {lastClip.unheardCount > 0 && (
              <div className="avatar-bubble-card-row">
                <span className="avatar-mark-dot" />
                {unheardText(lastClip.unheardCount)}
              </div>
            )}
            <div className="avatar-bubble-card-hint">Click to open {NAME}</div>
          </div>
        )}
      </>
    );
    return <>{bubbleView}{announcer}</>;
  }

  const replayTitleSuffix = newestUnheard ? ' (unheard)' : '';
  // Talk sits beside the text box, as a button with its name on it. When it cannot be used it says so in a few
  // words and the whole reason is its tooltip (and, for a screen reader, its description).
  const talkButton = talkVisible ? (
    <>
      <button
        type="button"
        className={`avatar-talk${live.enabled ? ' avatar-talk-on' : ''}`}
        onClick={onTalk}
        aria-pressed={live.enabled}
        // aria-disabled, like Replay: it stays focusable so the reason can be read and pressing it can say why.
        aria-disabled={talkUnavailable ? 'true' : undefined}
        // Unavailable, its name is what it shows ("Talk is not set up").
        aria-label={talkUnavailable ? undefined : TALK_LABEL}
        onFocus={() => { talkFocusedRef.current = true; }}
        onBlur={() => { talkFocusedRef.current = false; }}
        aria-describedby={talkUnavailable ? TALK_REASON_ID : undefined}
        title={talkUnavailable ?? `${live.enabled ? TALK_STOP_LABEL : TALK_LABEL}${talkShortcutHint}`}
        data-testid="avatar-talk"
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <rect x="6" y="1.5" width="4" height="8" rx="2" />
          <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.5M5.5 14.5h5" />
        </svg>
        <span>{talkUnavailable ? TALK_UNAVAILABLE_TEXT : 'Talk'}</span>
      </button>
      {talkUnavailable && <span id={TALK_REASON_ID} className="sr-only">{talkUnavailable}</span>}
    </>
  ) : null;
  const panelView = (
    // One element in every layout, with its children at the same places: the room is laid out by the stylesheet
    // (grid areas on `data-column-mode="room"`), so entering or leaving it unmounts nothing — not the 3D view,
    // not a half-typed message, not the scroll position of the conversation.
    <section
      className={`avatar-dock avatar-dock-${state}${liveReady ? ' avatar-dock-live' : ''}${sheet ? ' avatar-dock-sheet' : ''}${inRoom ? ' avatar-dock-room' : ''}${centredThread ? ' avatar-dock-centred' : ''}`}
      // The side columns' width is decided in one place (`avatarRoomRailWidth`) and handed to the stylesheet.
      style={layout.mode === 'room'
        ? (layout.rail ? { [SIDE_WIDTH_PROPERTY]: `${layout.sideWidth}px` } as CSSProperties : undefined)
        : sheet ? undefined : { width: columnWidth }}
      aria-label={inRoom ? ROOM_REGION_LABEL : COLUMN_REGION_LABEL}
      ref={dockRef}
      tabIndex={-1}
      data-testid="avatar-dock"
      data-column-mode={layout.mode}
      data-room-rail={inRoom ? (rail ? 'true' : 'false') : undefined}
      data-desk-columns={layout.mode === 'room' ? layout.columns : undefined}
      data-room-switch={roomSwitch}
      data-avatar-state={state}
      data-lucy-live={live.status}
      data-avatar-loaded={loaded ? 'true' : 'false'}
    >
      {!sheet && !inRoom && (
        <ColumnResizer
          width={columnWidth}
          maxWidth={layout.maxWidth}
          onResize={setDragWidth}
          onCommit={(width) => {
            setDragWidth(null);
            updateAvatarPanelPrefs({ width });
          }}
        />
      )}
      <div className="avatar-dock-header">
        <span className="avatar-dock-name">{NAME.toUpperCase()}</span>
        <span className="avatar-dock-state" data-testid="avatar-state-label">{liveStateLabel ?? STATE_LABEL[state]}</span>
        {inRoom && (
          // One plain line from the same data as the columns below.
          <span className="avatar-desk-summary" data-testid="avatar-desk-summary">{deskSummaryText(running.length, needsYouList.total)}</span>
        )}
        {scopeActive && selectedProject && (
          <span className="avatar-desk-scope" data-testid="avatar-desk-scope">
            <span className="avatar-desk-scope-label" title={selectedProject}>
              Project: {selectedProjectLabel || selectedProject}
            </span>
            {deskScope.hiddenWaitingCount > 0 && (
              <span
                className="avatar-desk-scope-hidden"
                data-testid="avatar-desk-scope-hidden"
                title={`${deskScope.hiddenWaitingCount} waiting ${deskScope.hiddenWaitingCount === 1 ? 'question or permission prompt' : 'questions or permission prompts'} outside this project`}
              >
                ({deskScope.hiddenWaitingCount} outside)
              </span>
            )}
            {onClearProjectFilter && (
              <button
                type="button"
                className="avatar-desk-scope-clear"
                onClick={onClearProjectFilter}
                data-testid="avatar-desk-scope-clear"
              >
                Show all projects
              </button>
            )}
          </span>
        )}
        <span className="avatar-dock-spacer" />
        {/* In the room Talk is up here, beside Replay; in the column it sits beside the text box. */}
        {inRoom && talkButton}
        <button
          type="button"
          className="avatar-dock-button avatar-dock-replay"
          onClick={() => onReplay()}
          // aria-disabled rather than disabled: a disabled button drops keyboard focus, and focus must stay
          // here after Replay is pressed (she is then busy until the clip ends).
          aria-disabled={replayUnavailable ? 'true' : undefined}
          aria-label={REPLAY_LABEL}
          aria-describedby={replayDescription ? REPLAY_DESCRIPTION_ID : undefined}
          title={replayUnavailable ?? `${REPLAY_LABEL}${replayTitleSuffix}`}
          data-testid="avatar-replay"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8a5 5 0 1 0 1.6-3.7M3 2.5v3h3" /><path d="M7 6v4l3-2z" /></svg>
          {newestUnheard && (
            <span className="avatar-unheard-dot avatar-dock-unheard" data-testid="avatar-unheard-dot" aria-hidden="true" />
          )}
          {replayDescription && <span id={REPLAY_DESCRIPTION_ID} className="sr-only">{replayDescription}</span>}
        </button>
        {/* The same button in both layouts, so keyboard focus stays on it across the switch. A full-width sheet
            already is the whole window, so it has no Desk button. */}
        {(inRoom || !sheet) && (
          <button
            type="button"
            ref={roomButtonRef}
            className="avatar-room-toggle"
            onClick={toggleRoom}
            title={`${inRoom ? ROOM_LEAVE_LABEL : ROOM_ENTER_TITLE}${roomShortcutHint}`}
            data-testid="avatar-room-toggle"
          >
            {inRoom ? (
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.5 2.5v4h4M6.5 13.5v-4h-4M9.5 6.5l4-4M6.5 9.5l-4 4" /></svg>
            ) : (
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5l-4.5 4.5M2.5 13.5l4.5-4.5" /></svg>
            )}
            <span>{inRoom ? ROOM_LEAVE_LABEL : ROOM_ENTER_LABEL}</span>
          </button>
        )}
        {!inRoom && (
          <button type="button" ref={minimiseButtonRef} className="avatar-dock-button" onClick={minimise} aria-label={`Minimise ${NAME}`} title="Minimise">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3l5 5-5 5" /></svg>
          </button>
        )}
      </div>
      {/* Decisions and Fleet: the desk's two side columns. A box of its own only in the two-column desk; elsewhere
          it has no box (`display: contents`), so the column's stack is what it always was. */}
      <div className="avatar-desk-left">
        <WaitingTray
          asks={asks}
          submit={operatorAsks.submit}
          nowMs={deskNowMs}
          dockRef={dockRef}
          rail={rail}
          needsYou={needsYouList}
          findings={findings}
          allAsks={scopedAllAsks}
          {...(projectScopeActive ? { permissionCards: deskScope.permissionCards } : {})}
          {...(onAnswerAsk ? { onAnswerAsk } : {})}
          {...(openTask ? { onOpenTask: openTask } : {})}
          {...(rail && openTask ? { onInspectTask: inspectTask } : {})}
          {...(onPermissionChoice ? { onPermissionChoice } : {})}
        />
        {rail && (
          <DeskFleet
            running={running}
            completed={completed}
            needsTaskIds={needsTaskIds}
            showFinishedProject={selectedProject === null}
            {...(openTask ? { onOpenTask: openTask } : {})}
            {...(openTask ? { onInspectTask: inspectTask } : {})}
          />
        )}
        {rail && <p className="avatar-desk-hints" data-testid="avatar-desk-hints">{DESK_HINT_TEXT}</p>}
      </div>
      {inRoom && inspectedTaskId && openTask && (
        <DeskTaskInspector key={inspectedTaskId} taskId={inspectedTaskId} onClose={closeInspector} onPopOut={openTask} />
      )}
      {/* The conversation: her 3D view, the thread and the composer. A labelled region in the desk. */}
      <div
        className="avatar-desk-conversation"
        {...(inRoom ? { role: 'region', 'aria-label': 'Conversation' } : {})}
        data-testid="avatar-desk-conversation"
      >
        <div className="avatar-dock-view" ref={viewRef}>
          {/* Always present and never hidden, only emptied: screen readers announce text added to a live
              region reliably only if the region was already there. */}
          <span className="avatar-dock-status" role="status">
            {error
              ? `The 3D view could not start (${error}). Spoken summaries still play.`
              : statusNotice
                ? <span key={replayNotice ? 'replay' : `unavailable-${unavailableNoticeSeq}`}>{statusNotice}</span>
                : loaded
                  ? ''
                  : 'Loading…'}
          </span>
        </div>
        <LucyThread
          entries={entries}
          clips={clips}
          nowMs={now}
          liveReady={liveReady}
          connecting={live.status === 'connecting'}
          replayUnavailable={replayUnavailable}
          replayReasonId={REPLAY_REASON_ID}
          onReplay={onReplay}
          pendingCards={<><LucyLaunchCard /><LucyActionCard /></>}
        />
        <LucyTypedInput leading={inRoom ? null : talkButton} roomy={inRoom} />
      </div>
    </section>
  );
  return <>{panelView}{announcer}</>;
}
