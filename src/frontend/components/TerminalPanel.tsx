import React, { useEffect, useRef, useState } from 'react';
import { Terminal, type ILink } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon, type ISearchOptions, type ISearchResultChangeEvent } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import { useKookrStore } from '../store/useStore.js';
import { isTerminalStatus } from '../../shared/contracts/task-status.js';
import { registerTerminalSend } from '../terminal-send.js';
import { copyText } from '../clipboard.js';
import { isMultilinePaste } from '../terminal-paste.js';
import {
  attachImagesToTerminal,
  dragCarriesFiles,
  imageFilesFromClipboard,
  planImageAttach,
  readClipboardImages,
  uploadTerminalImage,
} from '../terminal-image-attach.js';
import { TERMINAL_V2_PROTOCOL } from '../../shared/terminal-protocol.js';
import { ABSOLUTE_TUI_COLS } from '../../shared/absolute-tui-geometry.js';
import { createTerminalStreamClient, type TerminalStreamClient, type TerminalContinuity,
  type TerminalStreamState, type TerminalRetryBudget, type TerminalInputDeliveryState } from '../terminal-stream-client.js';
import { bindTerminalWriterTarget, createTerminalWriter } from '../terminal-writer.js';
import { createTerminalFitScheduler } from '../terminal-fit.js';
import { createTerminalLineCounter } from '../terminal-line-counter.js';
import { createTerminalScrollbackGuard } from '../terminal-scrollback.js';
import { askLucyWithContext } from '../store/lucy-ask-context.js';
import { isViewerCached } from '../viewer-session.js';
import { track } from '../telemetry.js';
import { installTerminalRenderer, type InstalledTerminalRenderer } from '../terminal-renderer.js';
import { createTerminalWheelScroller, type TerminalWheelScroller } from '../terminal-wheel.js';
import type { TurnState } from '../../shared/protocol.js';
import { reduceOperatorDraft, type OperatorDraftInput } from '../../shared/operator-draft.js';
import {
  discardRecoverableTerminalDrafts,
  findRecoverableTerminalDraft,
  UNSENT_DRAFTS_CLEARED_EVENT,
  loadUnsentTerminalDraft,
  saveUnsentTerminalDraft,
  type UnsentTerminalDraft,
} from '../store/unsent-terminal-drafts.js';
import {
  classifyEmptyEnterScreen,
  readTerminalRow,
  emptyEnterAdvances,
  terminalContentTail,
  updateTerminalInputDraft,
  type EmptyEnterAdvanceScreen,
} from '../terminal-input-draft.js';
import {
  DEFAULT_TERMINAL_FONT_SIZE,
  usePersistedTerminalFontSize,
} from '../hooks/usePersistedTerminalFontSize.js';

/**
 * Whether a session of `taskId` is still running, read from the dashboard's
 * live agent list. A draft left in a live session is still in its prompt, so
 * it is not a lost prompt to offer back.
 */
function isLiveSessionOf(taskId: string): (sessionName: string) => boolean {
  return (sessionName) => useKookrStore.getState().agents.some(
    (a) => a.agentId === sessionName && a.taskId === taskId && !isTerminalStatus(a.taskStatus ?? 'inProgress'),
  );
}

type EmptySubmitHandler = (screen: EmptyEnterAdvanceScreen) => void;

interface Props {
  tmuxName: string | null;
  visible: boolean;
  /**
   * When set to an absolute-position TUI agent (Grok Build), the panel pins
   * xterm columns to the agent's paint width (~200) with horizontal scroll
   * instead of FitAddon-shrinking to the container. Grok paints CUP cells out
   * near col 180–200 regardless of a short FitAddon width; fitting to ~70–100
   * cols leaves the browser pane nearly blank (only left-edge chrome).
   */
  agentType?: string | null;
  /**
   * Enter with nothing typed, on a screen that moves to the next task. Leave it
   * unset to send every Enter to the agent (the operator turned the shortcut off).
   */
  onEmptySubmit?: EmptySubmitHandler;
  /**
   * The agent's turn state from hook events. `waiting_for_input` (an unanswered
   * question) makes Enter on a screen the check cannot read go to the agent.
   */
  turnState?: TurnState | null;
  /** Click handler for a viewable file path detected in terminal output. */
  onOpenFile?: (path: string) => void;
  /**
   * The task this terminal belongs to. When set, the prompt being typed is
   * kept in this browser, and a draft left unsent in an earlier session of the
   * task (it was closed while the operator was writing) is offered back.
   */
  taskId?: string | null;
}

function usesAbsoluteTuiGeometry(agentType: string | null | undefined): boolean {
  return agentType === 'grok-build';
}

interface MenuState {
  x: number;
  y: number;
  hasSelection: boolean;
}

interface JumpLatestState {
  visible: boolean;
  lines: number;
}


// Matches file paths ending in a viewable extension, for click-to-view in the
// right pane. Requires a path prefix (/, ./, ../, ~/) to keep false positives
// out of ordinary prose. Absolute paths resolve cleanly server-side; relative
// ones are best-effort against the server cwd.
const VIEWABLE_FILE_RE = /(?:\.{0,2}\/|~\/)[\w./@+-]*\.(?:md|markdown|html?|png|jpe?g|gif|webp|svg)\b/gi;

const SEARCH_OPTIONS: ISearchOptions = {
  decorations: {
    matchBackground: '#164e63',
    matchBorder: '#22d3ee',
    matchOverviewRuler: '#22d3ee',
    activeMatchBackground: '#f59e0b',
    activeMatchBorder: '#fef3c7',
    activeMatchColorOverviewRuler: '#f59e0b',
  },
};

function getValidatedResize(cols: unknown, rows: unknown): { cols: number; rows: number } | null {
  if (typeof cols !== 'number' || typeof rows !== 'number') return null;
  if (!Number.isInteger(cols) || !Number.isInteger(rows)) return null;
  if (cols <= 0 || rows <= 0) return null;
  return { cols, rows };
}

function isTerminalAtBottom(terminal: Terminal): boolean {
  try {
    const buffer = terminal.buffer.active;
    return buffer.viewportY >= buffer.baseY || buffer.viewportY + terminal.rows >= buffer.length;
  } catch {
    return true;
  }
}

// Last rows the agent drew — used only as a menu backstop, not to decide draft
// emptiness (that stays byte-tracked). Rows are trimmed of trailing whitespace,
// and dim text on the input-box row (Claude's suggested prompt) is blanked.
function getVisibleTerminalTail(terminal: Terminal): string {
  try {
    const buffer = terminal.buffer.active;
    return terminalContentTail(
      buffer.length,
      terminal.rows,
      (index) => readTerminalRow(buffer.getLine(index)),
    );
  } catch {
    return '';
  }
}

/**
 * Decides whether Enter, pressed with nothing typed, moves to the next task.
 * Returns what the screen check saw when it does (`input_box` or
 * `unrecognized`), so the caller can record it, and null when Enter must go to
 * the agent instead.
 */
function emptyTerminalEnterAdvanceScreen(
  draft: string,
  terminal: Terminal,
  onEmptySubmit: EmptySubmitHandler | undefined,
  turnState: TurnState | null | undefined,
): EmptyEnterAdvanceScreen | null {
  // Emptiness stays byte-tracked (reliable across streaming/session switches) —
  // this preserves the prior draft-only navigation behavior exactly.
  if (draft.length !== 0 || !onEmptySubmit) return null;
  // Rendered-buffer backstops catch agent UI states that xterm's local draft
  // tracker cannot observe. If the agent is showing a selection menu
  // (Claude/Codex render these inline, so there is no terminal-mode signal —
  // only the marked numbered row and the "enter to select"/"press enter"
  // footer distinguish it), forward Enter so the highlighted choice is
  // confirmed instead of being swallowed as task navigation.
  // Adapter-injected prompt text is not visible to xterm's local onData draft
  // tracker either: if the input box visibly holds a user draft, forward Enter
  // to the agent instead of consuming it as empty-task navigation.
  // When the screen shows neither a menu nor the idle input box, the turn state
  // breaks the tie: an unanswered question keeps Enter with the agent (#3568).
  const screen = classifyEmptyEnterScreen(getVisibleTerminalTail(terminal));
  return emptyEnterAdvances(screen, turnState) ? screen : null;
}

export const TerminalPanel = React.memo(function TerminalPanel({ tmuxName, visible, agentType, onEmptySubmit, turnState, onOpenFile, taskId }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const restoreTerminalFocusRef = useRef(false);
  const writerRef = useRef<ReturnType<typeof createTerminalWriter> | null>(null);
  const continuityRef = useRef<TerminalContinuity>({ cursor: null, hadView: false });
  const retryBudgetRef = useRef<TerminalRetryBudget>({ attempts: [] });
  // Keep only unresolved warnings. Pane visibility, task selection, and parser
  // replacement are not delivery receipts; returning to a session must retain its warning.
  const inputDeliveryBySessionRef = useRef(new Map<string, TerminalInputDeliveryState>());
  const [terminalRevision, setTerminalRevision] = useState(0);
  const [streamState, setStreamState] = useState<TerminalStreamState>({ kind: 'negotiating' });
  const [historyDiscarded, setHistoryDiscarded] = useState(false);
  const rendererRef = useRef<InstalledTerminalRenderer | null>(null);
  const wheelScrollerRef = useRef<TerminalWheelScroller | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const fitSchedulerRef = useRef<ReturnType<typeof createTerminalFitScheduler> | null>(null);
  const lineCounterRef = useRef(createTerminalLineCounter());
  const absoluteTuiRef = useRef(usesAbsoluteTuiGeometry(agentType));
  absoluteTuiRef.current = usesAbsoluteTuiGeometry(agentType);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const controllerRef = useRef<TerminalStreamClient | null>(null);
  const currentTmuxRef = useRef<string | null>(null);
  const terminalInputDraftRef = useRef('');
  // The unsent prompt as text (escape sequences dropped), kept in browser
  // storage so it survives the task being closed under the operator.
  const operatorDraftRef = useRef('');
  const recoveredDraftRestoredRef = useRef(false);
  const taskIdRef = useRef(taskId ?? null);
  taskIdRef.current = taskId ?? null;
  const [recoveredDraft, setRecoveredDraft] = useState<UnsentTerminalDraft | null>(null);
  // Set once the operator put the recovered text back into the prompt. The
  // stored copy is kept until that prompt is sent (or erased): a paste into an
  // agent that is still booting can be swallowed, and the stored text would be
  // the only copy left.
  const [recoveredDraftRestored, setRecoveredDraftRestored] = useState(false);
  const onEmptySubmitRef = useRef(onEmptySubmit);
  const turnStateRef = useRef(turnState);
  turnStateRef.current = turnState;
  const onOpenFileRef = useRef(onOpenFile);
  const searchOpenRef = useRef(false);
  const visibleRef = useRef(visible);
  const lastSafePasteAtRef = useRef(0);
  const lastPasteEventAtRef = useRef(0);
  const atBottomRef = useRef(true);
  const pendingJumpLinesRef = useRef(0);
  const jumpLatestTimerRef = useRef<number | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  // Read by xterm's key handler, which is installed once and would otherwise
  // see a stale `menu`.
  const menuOpenRef = useRef(false);
  menuOpenRef.current = menu !== null;
  // Image drop/paste: `dropActive` shows the "drop here" overlay while a file
  // is dragged over the terminal; `imageNotice` reports upload progress and
  // results. `busy` marks the in-flight "Uploading…" text; every other notice
  // stays until the user dismisses it (no timer: an error that vanishes on its
  // own is easy to miss, especially with a screen reader).
  const [dropActive, setDropActive] = useState(false);
  const [imageNotice, setImageNotice] = useState<{ text: string; busy: boolean } | null>(null);
  const [jumpLatest, setJumpLatest] = useState<JumpLatestState>({ visible: false, lines: 0 });
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [searchFound, setSearchFound] = useState<boolean | null>(null);
  const [searchResult, setSearchResult] = useState<ISearchResultChangeEvent | null>(null);
  const [terminalFontSize, setTerminalFontSize] = usePersistedTerminalFontSize();
  /**
   * R3: block terminal send and show pending chrome until the new session's
   * complete parsed seed (wrong-agent mitigation during retained-screen attach).
   */
  const [attachPending, setAttachPending] = useState(false);
  const attachPendingRef = useRef(false);

  function clearJumpLatestTimer() {
    if (jumpLatestTimerRef.current === null) return;
    window.clearTimeout(jumpLatestTimerRef.current);
    jumpLatestTimerRef.current = null;
  }

  function resetJumpLatest() {
    lineCounterRef.current.reset();
    clearJumpLatestTimer();
    pendingJumpLinesRef.current = 0;
    atBottomRef.current = true;
    setJumpLatest((prev) => (
      prev.visible || prev.lines !== 0 ? { visible: false, lines: 0 } : prev
    ));
  }

  function hideJumpLatestAtBottom() {
    lineCounterRef.current.reset();
    clearJumpLatestTimer();
    pendingJumpLinesRef.current = 0;
    setJumpLatest((prev) => (
      prev.visible || prev.lines !== 0 ? { visible: false, lines: 0 } : prev
    ));
  }

  function scheduleJumpLatest(lines: number) {
    if (lines <= 0 || atBottomRef.current) return;
    pendingJumpLinesRef.current += lines;
    if (jumpLatestTimerRef.current !== null) return;

    jumpLatestTimerRef.current = window.setTimeout(() => {
      jumpLatestTimerRef.current = null;
      const pending = pendingJumpLinesRef.current;
      pendingJumpLinesRef.current = 0;
      if (pending <= 0 || atBottomRef.current) return;
      setJumpLatest((prev) => ({ visible: true, lines: prev.lines + pending }));
    }, 80);
  }

  function syncAtBottom(terminal: Terminal): boolean {
    const atBottom = isTerminalAtBottom(terminal);
    atBottomRef.current = atBottom;
    if (atBottom) hideJumpLatestAtBottom();
    return atBottom;
  }

  function handleJumpToLatest() {
    const terminal = terminalRef.current;
    if (!terminal) return;
    terminal.scrollToBottom();
    resetJumpLatest();
    terminal.focus();
  }

  function openSearch() {
    searchOpenRef.current = true;
    setSearchOpen(true);
    setMenu(null);
  }

  function closeSearch() {
    searchOpenRef.current = false;
    setSearchOpen(false);
    setSearchFound(null);
    setSearchResult(null);
    searchAddonRef.current?.clearDecorations();
    terminalRef.current?.focus();
  }

  function registerVisibleTerminalSend() {
    const controller = controllerRef.current;
    if (!visibleRef.current || !controller?.isEstablished() || attachPendingRef.current) {
      registerTerminalSend(null);
      return;
    }
    registerTerminalSend((data) => {
      if (!visibleRef.current || attachPendingRef.current) return;
      controllerRef.current?.sendInput(data);
    });
  }

  function markAttachPending(pending: boolean) {
    attachPendingRef.current = pending;
    setAttachPending(pending);
  }

  /**
   * Resolve the size to apply/send. Absolute-position TUIs (Grok) keep a
   * pinned column count so CUP cells land on-screen; FitAddon only drives rows.
   */
  function resolveTerminalSize(dims: { cols: number; rows: number } | undefined | null): { cols: number; rows: number } | null {
    if (!dims) return null;
    if (absoluteTuiRef.current) {
      return getValidatedResize(ABSOLUTE_TUI_COLS, dims.rows);
    }
    return getValidatedResize(dims.cols, dims.rows);
  }

  function refitRefreshAndNotifyResize() {
    fitSchedulerRef.current?.request(true);
  }

  function handleTerminalFontSizeShortcut(e: KeyboardEvent): boolean {
    if (!visibleRef.current || e.type !== 'keydown' || e.altKey || !(e.ctrlKey || e.metaKey)) {
      return false;
    }
    if (e.key === '+' || e.key === '=') {
      setTerminalFontSize((current) => current + 1);
    } else if (e.key === '-' || e.key === '_') {
      setTerminalFontSize((current) => current - 1);
    } else if (e.key === '0') {
      setTerminalFontSize(DEFAULT_TERMINAL_FONT_SIZE);
    } else {
      return false;
    }

    e.preventDefault();
    e.stopPropagation();
    return true;
  }

  function runSearch(term: string, direction: 'next' | 'previous', incremental = false) {
    const searchAddon = searchAddonRef.current;
    if (!searchAddon || term.length === 0) {
      searchAddon?.clearDecorations();
      setSearchFound(null);
      setSearchResult(null);
      return;
    }

    const options = direction === 'next' ? { ...SEARCH_OPTIONS, incremental } : SEARCH_OPTIONS;
    const found = direction === 'next'
      ? searchAddon.findNext(term, options)
      : searchAddon.findPrevious(term, options);
    setSearchFound(found);
  }

  useEffect(() => {
    onEmptySubmitRef.current = onEmptySubmit;
  }, [onEmptySubmit]);

  useEffect(() => {
    onOpenFileRef.current = onOpenFile;
  }, [onOpenFile]);

  useEffect(() => {
    visibleRef.current = visible;
    registerVisibleTerminalSend();
    if (visible) return;

    searchOpenRef.current = false;
    setSearchOpen(false);
    setSearchFound(null);
    setSearchResult(null);
    searchAddonRef.current?.clearDecorations();
    setMenu(null);
    hideJumpLatestAtBottom();
    if (useKookrStore.getState().focusZone === 'terminal') {
      useKookrStore.getState().setFocusZone('none');
    }
  }, [visible]);

  useEffect(() => {
    if (!containerRef.current) return;

    // Create terminal instance
    const terminal = new Terminal({
      cursorBlink: true,
      fontSize: terminalFontSize,
      fontFamily: "'JetBrains Mono', 'Fira Code', 'SF Mono', monospace",
      scrollback: 10000,
      // Scroll tuning cribbed from the VS Code / JupyterLab / Hyper / Theia
      // comparison in ~/git/deepresearch/deepresearch_report2.md:
      // - fastScrollSensitivity: Alt+wheel → 5× base speed (VS Code default).
      // - scrollSensitivity: baseline wheel step in lines.
      // - scrollOnEraseInDisplay: clear-screen scrolls output into scrollback
      //   instead of discarding it (VS Code sets this explicitly).
      // - scrollOnUserInput: false — don't yank the viewport to the bottom
      //   when the user types while scrolled up. Added in xterm.js 5.1.0 for
      //   this exact UX.
      fastScrollSensitivity: 5,
      scrollSensitivity: 1,
      scrollOnEraseInDisplay: true,
      scrollOnUserInput: false,
      theme: {
        background: '#0a0c12',
        foreground: '#b2bace',
        cursor: '#2dd4bf',
        cursorAccent: '#0a0c12',
        selectionBackground: 'rgba(45, 212, 191, 0.2)',
        black: '#0f1117',
        red: '#f87171',
        green: '#34d399',
        yellow: '#fbbf24',
        blue: '#60a5fa',
        magenta: '#a78bfa',
        cyan: '#2dd4bf',
        white: '#dfe4f0',
        brightBlack: '#3f4a62',
        brightRed: '#fca5a5',
        brightGreen: '#6ee7b7',
        brightYellow: '#fde68a',
        brightBlue: '#93c5fd',
        brightMagenta: '#c4b5fd',
        brightCyan: '#5eead4',
        brightWhite: '#f1f5f9',
      },
    });

    const fitAddon = new FitAddon();
    const searchAddon = new SearchAddon();
    terminal.loadAddon(fitAddon);
    terminal.loadAddon(searchAddon);
    terminal.loadAddon(new WebLinksAddon());

    // Make viewable file paths in terminal output clickable -> open the file
    // viewer pane. WebLinksAddon (above) still owns http(s) URLs; this only adds
    // local file paths. Single-row matches only (no wrapped-line stitching).
    const fileLinkDisposable = terminal.registerLinkProvider({
      provideLinks(y, callback) {
        if (!onOpenFileRef.current) {
          callback(undefined);
          return;
        }
        const line = terminal.buffer.active.getLine(y - 1);
        if (!line) {
          callback(undefined);
          return;
        }
        const text = line.translateToString(true);
        const links: ILink[] = [];
        VIEWABLE_FILE_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = VIEWABLE_FILE_RE.exec(text)) !== null) {
          const matched = m[0];
          const startX = m.index;
          links.push({
            text: matched,
            // xterm ranges are 1-based and inclusive on both ends.
            range: { start: { x: startX + 1, y }, end: { x: startX + matched.length, y } },
            activate: (_e, t) => onOpenFileRef.current?.(t),
          });
          if (VIEWABLE_FILE_RE.lastIndex === m.index) VIEWABLE_FILE_RE.lastIndex++;
        }
        callback(links.length > 0 ? links : undefined);
      },
    });

    const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform ?? '');

    // Let Alt+key combinations bubble to the global shortcut handler
    // instead of being swallowed by xterm.js, and handle standard browser
    // terminal copy/paste shortcuts cleanly across Linux, Windows, and macOS.
    terminal.attachCustomKeyEventHandler((e) => {
      if (!visibleRef.current) return false;
      if (handleTerminalFontSizeShortcut(e)) return false;
      const lowerKey = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.type === 'keydown' && lowerKey === 'f') {
        e.preventDefault();
        e.stopPropagation();
        openSearch();
        return false;
      }
      if (e.type === 'keydown' && e.ctrlKey && !e.altKey && !e.metaKey && lowerKey === 'c') {
        if (e.shiftKey) {
          // Ctrl+Shift+C: universal Linux/Windows terminal copy. Prevent
          // default so Chrome does not open DevTools Inspect Element.
          e.preventDefault();
          e.stopPropagation();
          const sel = terminal.getSelection();
          if (sel) void copyText(sel).catch(() => {});
          return false;
        }
        if (!isMac && terminal.hasSelection()) {
          // Ctrl+C with an active selection copies instead of sending SIGINT on
          // Linux/Windows; clearing selection makes a second Ctrl+C interrupt
          // as expected. On macOS, Cmd+C is copy so Ctrl+C stays SIGINT.
          e.preventDefault();
          e.stopPropagation();
          const sel = terminal.getSelection();
          if (sel) void copyText(sel).catch(() => {});
          terminal.clearSelection();
          return false;
        }
      }
      if (e.type === 'keydown' && e.metaKey && !e.ctrlKey && !e.altKey && lowerKey === 'c' && terminal.hasSelection()) {
        // Let macOS Cmd+C fire the browser's native `copy` event on xterm.
        return false;
      }
      if (e.type === 'keydown' && e.ctrlKey && !e.altKey && !e.metaKey && lowerKey === 'v' && (e.shiftKey || !isMac)) {
        // Let the browser deliver a native `paste` event instead of letting
        // xterm cancel the keydown and emit raw ^V (0x16) to the PTY. On macOS,
        // Cmd+V is paste so plain Ctrl+V stays literal ^V for terminal TUIs.
        return false;
      }
      if (searchOpenRef.current && e.type === 'keydown' && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeSearch();
        return false;
      }
      if (menuOpenRef.current && e.type === 'keydown' && e.key === 'Escape') {
        // Escape dismisses the right-click menu. Without this branch xterm
        // sends ESC to the agent (which interrupts a running turn) and cancels
        // the event, so the window listener that closes the menu never runs.
        e.preventDefault();
        e.stopPropagation();
        setMenu(null);
        return false;
      }
      if (e.altKey && e.type === 'keydown') return false;
      if (e.metaKey && e.ctrlKey && e.type === 'keydown') return false;
      return true;
    });

    terminal.open(containerRef.current);
    const renderer = installTerminalRenderer(terminal, {
      onChange: (status) => track({ type: 'terminal_renderer_changed', ...status }),
    });
    rendererRef.current = renderer;

    const fitScheduler = createTerminalFitScheduler({
      canFit: () => visibleRef.current
        && (!continuityRef.current.hadView || !!controllerRef.current?.isEstablished()),
      getDimensions: () => resolveTerminalSize(fitAddon.proposeDimensions()),
      getCurrentDimensions: () => ({ cols: terminal.cols, rows: terminal.rows }),
      resize: (cols, rows) => terminal.resize(cols, rows),
      refresh: () => { if (terminal.rows > 0) terminal.refresh(0, terminal.rows - 1); },
    });
    fitSchedulerRef.current = fitScheduler;
    fitScheduler.flush();
    // FitAddon can return nothing before layout. Grok still needs a 200-col
    // parser *before* the reconstructed seed is written, or CUP cells land
    // off-screen in the default 80-col xterm.
    if (absoluteTuiRef.current) {
      const rows = terminal.rows > 0 ? terminal.rows : 24;
      if (terminal.cols !== ABSOLUTE_TUI_COLS) terminal.resize(ABSOLUTE_TUI_COLS, rows);
    }

    terminalRef.current = terminal;
    const scrollbackGuard = createTerminalScrollbackGuard(terminal, () => setHistoryDiscarded(true));
    const writer = createTerminalWriter({
      terminal: bindTerminalWriterTarget(terminal, () => {
        scrollbackGuard.reset();
        setHistoryDiscarded(false);
      }),
      onStall: () => {
        controllerRef.current?.stop();
        // Recreating xterm discards the retained view: start cold with a fresh view
        // instead of stalling on "parser continuity unavailable" or reporting warm.
        continuityRef.current.cursor = null;
        continuityRef.current.hadView = false;
        continuityRef.current.resumeUnavailable = false;
        continuityRef.current.seedNotice = undefined;
        setStreamState({ kind: visibleRef.current && currentTmuxRef.current ? 'negotiating' : 'suspended' });
        markAttachPending(true);
        setTerminalRevision((revision) => revision + 1);
      },
    });
    writerRef.current = writer;
    fitAddonRef.current = fitAddon;
    searchAddonRef.current = searchAddon;
    const searchResultDisposable = searchAddon.onDidChangeResults((event) => {
      setSearchResult(event);
      if (event.resultCount === 0) {
        setSearchFound(false);
      }
    });
    const scrollDisposable = terminal.onScroll(() => {
      syncAtBottom(terminal);
      scrollbackGuard.viewportChanged();
    });
    const selectionDisposable = terminal.onSelectionChange(() => scrollbackGuard.selectionChanged());

    // Track focus zone via DOM events (xterm v6 removed onFocus/onBlur)
    const container = containerRef.current;
    function handleTermFocus() {
      if (!visibleRef.current) return;
      const prev = useKookrStore.getState().focusZone;
      useKookrStore.getState().setFocusZone('terminal');
      track({ type: 'focus_zone_changed', from: prev, to: 'terminal' });
    }
    function handleTermBlur() {
      const current = useKookrStore.getState().focusZone;
      if (current === 'terminal') {
        useKookrStore.getState().setFocusZone('none');
        track({ type: 'focus_zone_changed', from: 'terminal', to: 'none' });
      }
    }
    container.addEventListener('focusin', handleTermFocus);
    container.addEventListener('focusout', handleTermBlur);

    // Right-click → custom Copy/Paste popover. With terminal mouse tracking off,
    // the browser would otherwise show its default page context menu, which
    // is not what terminal users expect for copy/paste.
    function handleContextMenu(e: Event) {
      const mouseEvent = e as MouseEvent;
      mouseEvent.preventDefault();
      if (!visibleRef.current) return;
      const rect = container.getBoundingClientRect();
      setMenu({
        x: mouseEvent.clientX - rect.left,
        y: mouseEvent.clientY - rect.top,
        hasSelection: terminal.hasSelection(),
      });
    }
    container.addEventListener('contextmenu', handleContextMenu);

    // Paste interception — capture phase, before xterm.js.
    //
    // xterm streams a pasted blob to the PTY as raw bytes, newlines included.
    // Agent TUIs (Codex, Claude Code) treat each newline as an Enter submit,
    // so one paste of JSON / logs / a stack trace becomes dozens of prompts
    // (kookr #356). Intercept the browser paste here: multiline content goes
    // through a structured `paste` WS frame the server delivers as one atomic
    // bracketed paste. Single-line pastes are byte-identical to typing and are
    // left on xterm's raw path untouched. Raw multiline paste stays available
    // through the explicit "Paste raw" context-menu action.
    function handlePasteCapture(e: ClipboardEvent) {
      lastPasteEventAtRef.current = Date.now();
      const pasted = e.clipboardData?.getData('text') ?? '';
      if (!pasted) {
        // An image on the clipboard with no text: upload it and paste its path
        // instead of silently doing nothing. A clipboard that also holds text
        // (spreadsheet cells, a web selection) deliberately stays a text paste;
        // a text-less clipboard with no image falls through untouched.
        //
        // This runs only when the browser delivers a `paste` event: macOS
        // Cmd+V, Linux/Windows Ctrl+V and Ctrl+Shift+V (yielded above so xterm
        // never sends ^V alongside the paste), Shift+Insert, or Edit ▸ Paste.
        // On macOS, plain Ctrl+V still belongs to xterm (^V) so Claude Code /
        // Codex handle host-clipboard image paste once without double-attaching.
        // The right-click "Paste" action (handlePaste) is the explicit
        // clipboard-image path on every platform.
        const images = imageFilesFromClipboard(e.clipboardData);
        if (images.length > 0 && visibleRef.current) {
          e.preventDefault();
          e.stopImmediatePropagation();
          void attachImageFiles(images);
        }
        return;
      }
      if (!isMultilinePaste(pasted)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      sendSafePaste(pasted);
    }
    container.addEventListener('paste', handlePasteCapture, { capture: true });

    // DOM keyboard events arrive before xterm's `onData`. Use that early
    // phase for paste fallback and empty-Enter navigation before xterm can
    // forward ambiguous bytes to the agent.
    function handleKeyDownCapture(e: KeyboardEvent) {
      const isPasteShortcut =
        e.type === 'keydown'
        && e.key.toLowerCase() === 'v'
        && !e.altKey
        && !e.isComposing
        && ((e.metaKey && !e.ctrlKey) || (e.ctrlKey && !e.metaKey && (e.shiftKey || !isMac)));
      if (isPasteShortcut) {
        const keydownAt = Date.now();
        const isShiftPaste = e.shiftKey;
        window.setTimeout(() => {
          if (Math.max(lastPasteEventAtRef.current, lastSafePasteAtRef.current) >= keydownAt) return;
          void pasteFromClipboard(
            (text) => {
              if (isMultilinePaste(text)) sendSafePaste(text);
              else terminalRef.current?.paste(text);
            },
            isShiftPaste ? (images) => { void attachImageFiles(images); } : undefined,
          );
        }, 0);
        return;
      }
      if (e.key !== 'Enter' || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
      const advanceScreen = emptyTerminalEnterAdvanceScreen(
        terminalInputDraftRef.current,
        terminal,
        onEmptySubmitRef.current,
        turnStateRef.current,
      );
      if (!advanceScreen) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onEmptySubmitRef.current?.(advanceScreen);
    }
    container.addEventListener('keydown', handleKeyDownCapture, { capture: true });

    // Wheel override — capture phase, before xterm.js.
    // Without this, xterm.js converts wheel to application-cursor-key bytes
    // (ESC O A / ESC O B) whenever the child has enabled DECSET ?1 or is in
    // alt-screen. Those bytes reach Claude Code / Codex and cycle the agent's
    // prompt history instead of scrolling the terminal — the user-visible
    // "scrolling doesn't work" bug. Scroll xterm.js's own scrollback instead.
    const wheelScroller = createTerminalWheelScroller({
      getViewport: () => ({
        rows: terminal.rows,
        viewportY: terminal.buffer.active.viewportY,
        baseY: terminal.buffer.active.baseY,
      }),
      scrollLines: (lines) => terminal.scrollLines(lines),
    });
    wheelScrollerRef.current = wheelScroller;
    function handleWheelOverride(e: WheelEvent) {
      if (visibleRef.current) wheelScroller.handleWheel(e);
      e.stopImmediatePropagation();
      e.preventDefault();
    }
    container.addEventListener('wheel', handleWheelOverride, {
      capture: true,
      passive: false,
    });

    // Handle container resize
    const resizeObserver = new ResizeObserver(() => {
      fitScheduler.request();
    });
    resizeObserver.observe(container);
    if (restoreTerminalFocusRef.current && visibleRef.current && !searchOpenRef.current) terminal.focus();
    restoreTerminalFocusRef.current = false;

    return () => {
      // Parser recovery replaces the textarea. Preserve its focus only when it
      // owns focus at teardown; search and other panes keep their own focus.
      restoreTerminalFocusRef.current = terminal.textarea === document.activeElement;
      container.removeEventListener('focusin', handleTermFocus);
      container.removeEventListener('focusout', handleTermBlur);
      container.removeEventListener('wheel', handleWheelOverride, { capture: true });
      wheelScroller.dispose();
      wheelScrollerRef.current = null;
      container.removeEventListener('contextmenu', handleContextMenu);
      container.removeEventListener('paste', handlePasteCapture, { capture: true });
      container.removeEventListener('keydown', handleKeyDownCapture, { capture: true });
      resizeObserver.disconnect();
      fitScheduler.dispose();
      fitSchedulerRef.current = null;
      searchResultDisposable.dispose();
      scrollDisposable.dispose();
      selectionDisposable.dispose();
      scrollbackGuard.dispose();
      renderer.dispose();
      rendererRef.current = null;
      clearJumpLatestTimer();
      fileLinkDisposable.dispose();
      writer.dispose();
      writerRef.current = null;
      terminal.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
      searchAddonRef.current = null;
    };
  }, [terminalRevision]);

  useEffect(() => {
    wheelScrollerRef.current?.reset();
    return () => wheelScrollerRef.current?.reset();
  }, [tmuxName, visible]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    terminal.options.fontSize = terminalFontSize;
    refitRefreshAndNotifyResize();
  }, [terminalFontSize, terminalRevision]);

  useEffect(() => {
    if (!searchOpen) return;
    const rafId = requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
    return () => cancelAnimationFrame(rafId);
  }, [searchOpen]);

  // Close the context menu on any click or Escape outside it.
  useEffect(() => {
    if (!menu) return;
    function closeMenu() { setMenu(null); }
    // Capture phase: the global "deselect task" shortcut listens on the same
    // target in the bubble phase, and stopPropagation cannot stop a sibling
    // listener on the same target and phase. Capture runs first, so the menu
    // takes Escape alone (and xterm never sees it, so no ESC byte reaches the agent).
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setMenu(null);
    }
    window.addEventListener('mousedown', closeMenu);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', closeMenu);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [menu]);

  /** Follow the unsent prompt and keep it in browser storage for this task + session. */
  function trackOperatorDraft(input: OperatorDraftInput) {
    const hadDraft = operatorDraftRef.current.length > 0;
    operatorDraftRef.current = reduceOperatorDraft(operatorDraftRef.current, input);
    const owner = taskIdRef.current;
    const session = currentTmuxRef.current;
    if (owner && session) saveUnsentTerminalDraft(owner, session, operatorDraftRef.current);
    // The restored prompt was sent (or erased on purpose): the old copy is done.
    if (hadDraft && operatorDraftRef.current.length === 0 && recoveredDraftRestoredRef.current && owner) {
      discardRecoverableTerminalDrafts(owner, session, isLiveSessionOf(owner));
      recoveredDraftRestoredRef.current = false;
      setRecoveredDraftRestored(false);
      setRecoveredDraft(null);
    }
  }

  function restoreRecoveredDraft() {
    const draft = recoveredDraft;
    if (!draft || !sendSafePaste(draft.text)) return;
    recoveredDraftRestoredRef.current = true;
    setRecoveredDraftRestored(true);
    terminalRef.current?.focus();
  }

  async function copyRecoveredDraft() {
    if (!recoveredDraft) return;
    try { await copyText(recoveredDraft.text); } catch { /* clipboard denied */ }
  }

  function dismissRecoveredDraft() {
    if (recoveredDraft) discardRecoverableTerminalDrafts(recoveredDraft.taskId, currentTmuxRef.current, isLiveSessionOf(recoveredDraft.taskId));
    setRecoveredDraft(null);
    terminalRef.current?.focus();
  }

  /**
   * Route a paste through the server's bracketed-paste path (kookr #356):
   * one structured WS frame the SessionBridge turns into a single atomic
   * paste, instead of raw bytes whose newlines each submit a prompt.
   */
  function sendSafePaste(text: string): boolean {
    if (controllerRef.current?.paste(text)) {
      lastSafePasteAtRef.current = Date.now();
      terminalInputDraftRef.current += text;
      trackOperatorDraft({ text, paste: true });
      return true;
    }
    return false;
  }

  /** Show (or with `null`, clear) the notice about an image drop/paste. */
  function showImageNotice(text: string | null, busy = false) {
    setImageNotice(text === null ? null : { text, busy });
  }

  // Drag & drop images. These sit on the panel root, not the xterm element,
  // so a drop that lands on an overlay sibling (a notice, the search bar, the
  // jump-to-latest button) is claimed too. Cancelling `dragenter`/`dragover`
  // is what makes the browser deliver `drop` — and stops Chrome from
  // navigating the whole dashboard tab to the dropped file. Only file drags
  // are claimed; dragged text and links keep their default behavior.
  function handlePanelDragOver(e: React.DragEvent<HTMLDivElement>) {
    if (!dragCarriesFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (visibleRef.current) setDropActive(true);
  }
  function handlePanelDragLeave(e: React.DragEvent<HTMLDivElement>) {
    // Moving between the panel's child elements also fires dragleave; only
    // hide the overlay when the pointer actually leaves the panel.
    if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
    setDropActive(false);
  }
  function handlePanelDrop(e: React.DragEvent<HTMLDivElement>) {
    if (!dragCarriesFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    setDropActive(false);
    if (!visibleRef.current) return;
    void attachImageFiles(Array.from(e.dataTransfer.files ?? []));
  }

  /**
   * Upload dropped / pasted images and paste their host paths into the agent's
   * prompt (see terminal-image-attach.ts for why a path, not the bytes).
   * Never submits: the user adds their question and presses Enter themselves.
   */
  async function attachImageFiles(files: File[]) {
    const targetSession = currentTmuxRef.current;
    const controller = controllerRef.current;
    const isStillTarget = () => visibleRef.current
      && currentTmuxRef.current === targetSession
      && controllerRef.current === controller
      && !!controller?.isEstablished()
      && !attachPendingRef.current;
    if (!targetSession || !isStillTarget()) {
      showImageNotice('Terminal is not connected — image not attached.');
      return;
    }
    const plan = planImageAttach(files);
    if (plan.accepted.length === 0) {
      showImageNotice(plan.skipped.join('; ') || 'No image to attach.');
      return;
    }
    showImageNotice(
      plan.accepted.length === 1 ? 'Uploading image…' : `Uploading ${plan.accepted.length} images…`,
      true,
    );
    const outcome = await attachImagesToTerminal(plan.accepted, {
      upload: (file) => uploadTerminalImage(file),
      isStillTarget,
      paste: (text) => sendSafePaste(text),
    });
    if (outcome.status === 'stale') {
      showImageNotice('The terminal changed while the image was uploading — it was not attached.');
      return;
    }
    const problems = [...outcome.failures, ...plan.skipped];
    if (outcome.status === 'attached') {
      showImageNotice(problems.length > 0
        ? `Attached ${outcome.attached} image${outcome.attached === 1 ? '' : 's'}; skipped: ${problems.join('; ')}`
        : null);
      terminalRef.current?.focus();
    } else {
      showImageNotice(`Image not attached — ${problems.join('; ')}`);
    }
  }

  /**
   * Escape hatch: forward a paste verbatim as raw PTY bytes. Newlines act as
   * Enter submissions — intended for shell-style workflows where that is what
   * the user wants. Sent as a binary frame so the payload can never be
   * misread as a JSON control frame.
   */
  function sendRawPaste(text: string) {
    if (controllerRef.current?.sendInput(new TextEncoder().encode(text))) {
      terminalInputDraftRef.current = updateTerminalInputDraft(terminalInputDraftRef.current, text);
      trackOperatorDraft({ text });
    }
  }

  /** Hand the selected text, and the task the terminal belongs to, to Lucy's next request (issue #4368). */
  function handleAskLucy() {
    const selection = terminalRef.current?.getSelection();
    const owner = taskIdRef.current ?? undefined;
    if (selection?.trim()) {
      const name = owner ? useKookrStore.getState().agents.find((a) => a.taskId === owner)?.taskName : undefined;
      askLucyWithContext({
        ...(owner ? { taskId: owner } : {}),
        ...(name ? { taskName: name } : {}),
        selectionExcerpt: selection,
        prompt: 'What does the text I selected mean, and what should I do about it?',
        autoSend: true,
      });
    }
    setMenu(null);
  }

  async function handleCopy() {
    const sel = terminalRef.current?.getSelection();
    if (sel) {
      try { await copyText(sel); } catch { /* clipboard denied */ }
    }
    setMenu(null);
  }

  /**
   * Read the clipboard and hand the text to `route`. Shared by the two
   * context-menu paste actions so their clipboard-permission handling and
   * menu dismissal cannot drift apart.
   */
  async function pasteFromClipboard(route: (text: string) => void, routeImages?: (images: File[]) => void) {
    const controller = controllerRef.current;
    if (!visibleRef.current || !controller?.isEstablished()) return;
    // Clipboard permission prompts can outlive a selection change. Never send
    // their result to the newly selected agent, even if it is already ready.
    const sameTerminal = () => visibleRef.current && controllerRef.current === controller
      && controller.isEstablished();
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        if (sameTerminal()) route(text);
      } else if (routeImages) {
        // No text: the clipboard may hold a screenshot. Only callers that opt
        // in get it (the explicit "Paste" menu action, not the Ctrl+V fallback).
        const images = await readClipboardImages(navigator.clipboard);
        if (images.length > 0 && sameTerminal()) routeImages(images);
      }
    } catch { /* clipboard denied */ }
    setMenu(null);
  }

  function handlePaste() {
    // Multiline → safe path; a single-line paste is byte-identical to typing,
    // so xterm's raw path is fine and stays untouched.
    void pasteFromClipboard((text) => {
      if (isMultilinePaste(text)) sendSafePaste(text);
      else terminalRef.current?.paste(text);
    }, (images) => { void attachImageFiles(images); });
  }

  function handlePasteRaw() {
    void pasteFromClipboard(sendRawPaste);
  }

  // A prompt left unsent in an earlier session of this task (the task was
  // closed while the operator was writing it) is offered back on reopen.
  useEffect(() => {
    setRecoveredDraft(taskId ? findRecoverableTerminalDraft(taskId, tmuxName, isLiveSessionOf(taskId)) : null);
    recoveredDraftRestoredRef.current = false;
    setRecoveredDraftRestored(false);
  }, [taskId, tmuxName]);

  // Text was sent to this session from outside the terminal (the reply box,
  // Lucy): drafts stored for it may be gone. Reload this session's copy from
  // storage instead of blanking it, so a draft written after the delivery
  // (still in storage) is not overwritten by the next keystroke.
  useEffect(() => {
    function onCleared(event: Event) {
      if ((event as CustomEvent<{ taskId?: string }>).detail?.taskId !== taskIdRef.current) return;
      const owner = taskIdRef.current;
      const session = currentTmuxRef.current;
      operatorDraftRef.current = owner && session ? loadUnsentTerminalDraft(owner, session) : '';
      // A draft the operator restored from an ended session was just sent from
      // outside the terminal: that session's stored copy is done too.
      if (owner && recoveredDraftRestoredRef.current) {
        discardRecoverableTerminalDrafts(owner, session, isLiveSessionOf(owner));
        recoveredDraftRestoredRef.current = false;
        setRecoveredDraftRestored(false);
      }
      setRecoveredDraft(owner ? findRecoverableTerminalDraft(owner, session, isLiveSessionOf(owner)) : null);
    }
    window.addEventListener(UNSENT_DRAFTS_CLEARED_EVENT, onCleared);
    return () => window.removeEventListener(UNSENT_DRAFTS_CLEARED_EVENT, onCleared);
  }, []);

  // One protocol owner per selected, visible terminal. The writer itself lives
  // with xterm, so a previous socket's parser must drain before replacement.
  useEffect(() => {
    const terminal = terminalRef.current;
    const writer = writerRef.current;
    if (!terminal || !writer) return;
    const previousSessionId = currentTmuxRef.current;
    const sessionChanged = tmuxName !== previousSessionId;
    if (sessionChanged) {
      continuityRef.current = { cursor: null, hadView: false };
      retryBudgetRef.current = { attempts: [] };
      terminalInputDraftRef.current = '';
      // Pick up where this session's prompt was left (switching tasks, or a
      // page reload), so the next keystroke does not overwrite the saved draft
      // with a draft rebuilt from nothing.
      operatorDraftRef.current = taskIdRef.current && tmuxName
        ? loadUnsentTerminalDraft(taskIdRef.current, tmuxName)
        : '';
      resetJumpLatest();
      searchOpenRef.current = false;
      setSearchOpen(false);
      setSearchTerm('');
      setSearchFound(null);
      setSearchResult(null);
      searchAddonRef.current?.clearDecorations();
      showImageNotice(null);
      setDropActive(false);
      currentTmuxRef.current = tmuxName;
    }
    if (!visible || !tmuxName) {
      registerTerminalSend(null);
      markAttachPending(false);
      if (!tmuxName) writer.begin().barrier(() => {});
      return;
    }

    const continuity = continuityRef.current;
    // A retained parser must keep its dimensions until the resume decision.
    if (!continuity.hadView) fitSchedulerRef.current?.flush();
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${protocol}//${window.location.host}/ws/terminal/${encodeURIComponent(tmuxName)}`;
    const renderer = rendererRef.current;
    const inputDelivery = inputDeliveryBySessionRef.current.get(tmuxName) ?? { uncertain: false };
    const controller = createTerminalStreamClient({
      writer, continuity, retryBudget: retryBudgetRef.current, inputDelivery,
      createSocket: () => {
        const ws = new WebSocket(url, TERMINAL_V2_PROTOCOL);
        // Set before the handshake completes so the first PTY frame is not a Blob.
        ws.binaryType = 'arraybuffer';
        return ws;
      },
      getSize: () => {
        const fitted = getValidatedResize(terminal.cols, terminal.rows)
          ?? fitAddonRef.current?.proposeDimensions()
          ?? null;
        return resolveTerminalSize(fitted)
          ?? { cols: absoluteTuiRef.current ? ABSOLUTE_TUI_COLS : 80, rows: 24 };
      },
      onState: (next) => {
        if (inputDelivery.uncertain) inputDeliveryBySessionRef.current.set(tmuxName, inputDelivery);
        else inputDeliveryBySessionRef.current.delete(tmuxName);
        setStreamState(next);
        markAttachPending(next.kind !== 'live');
        registerVisibleTerminalSend();
        if (next.kind === 'live') fitSchedulerRef.current?.request(true);
      },
      onOutput: (bytes) => {
        const atBottom = syncAtBottom(terminal);
        scheduleJumpLatest(atBottom ? 0 : lineCounterRef.current.count(bytes));
      },
      getMetadata: () => ({
        fromSessionId: previousSessionId, toSessionId: tmuxName, agentType: agentType ?? null,
        clientWarm: continuity.hadView, warmLabel: continuity.hadView ? 'warm' : 'cold',
        renderer: renderer?.renderer ?? 'dom', rendererFallback: renderer?.fallbackReason ?? null,
      }),
      onTelemetry: track,
    });
    controllerRef.current = controller;
    controller.start();

    const inputDisposable = terminal.onData((data) => {
      if (!visibleRef.current) return;
      const advanceScreen = data === '\r'
        ? emptyTerminalEnterAdvanceScreen(
          terminalInputDraftRef.current, terminal, onEmptySubmitRef.current, turnStateRef.current,
        )
        : null;
      if (advanceScreen) {
        onEmptySubmitRef.current?.(advanceScreen);
        return;
      }
      if (!controller.isEstablished()) return;
      if (controller.sendInput(data)) {
        terminalInputDraftRef.current = updateTerminalInputDraft(terminalInputDraftRef.current, data);
        trackOperatorDraft({ text: data });
      }
    });

    const resizeDisposable = terminal.onResize(({ cols, rows }) => {
      if (!visibleRef.current) return;
      const size = getValidatedResize(cols, rows);
      if (!size) return;
      controller.resize(size.cols, size.rows);
    });
    return () => {
      registerTerminalSend(null);
      inputDisposable.dispose();
      resizeDisposable.dispose();
      controller.stop();
      controllerRef.current = null;
    };
  }, [tmuxName, visible, terminalRevision]);

  // Refit + repaint when the parent explicitly reveals the terminal. Driving
  // this from the real pane/tab state is more reliable than observing
  // intersections after ancestor display:none toggles. The refresh() call is
  // load-bearing: xterm keeps its old canvas across a display:none cycle, so
  // Codex's static screen stays stale until fresh bytes arrive unless we
  // force a redraw of the retained buffer.
  useEffect(() => {
    if (!visible) return;
    refitRefreshAndNotifyResize();
  }, [visible]);

  const focusZone = useKookrStore((s) => s.focusZone);
  // Keep the inline notice strip mounted while suspending/reconnecting the same
  // session so it does not collapse and bounce xterm's height by one banner row.
  const retainedNotice = tmuxName && currentTmuxRef.current === tmuxName
    && (streamState.kind === 'negotiating' || streamState.kind === 'seeding'
      || streamState.kind === 'suspended' || streamState.kind === 'unavailable')
    ? continuityRef.current.seedNotice
    : undefined;
  const noticeHistoryAvailable = !attachPending ? Boolean(streamState.historyAvailable) : Boolean(retainedNotice?.historyAvailable);
  const noticeApproximate = !attachPending ? Boolean(streamState.approximate) : Boolean(retainedNotice?.approximate);
  const searchStatus = searchTerm.length === 0
    ? ''
    : searchFound === false || searchResult?.resultCount === 0
      ? 'No matches'
      : searchResult && searchResult.resultCount > 0 && searchResult.resultIndex >= 0
        ? `${searchResult.resultIndex + 1}/${searchResult.resultCount}`
        : '';

  return (
    <div
      className={`terminal-col kookr-tour-target-layout${focusZone === 'terminal' ? ' zone-active' : ''}`}
      onDragEnter={handlePanelDragOver}
      onDragOver={handlePanelDragOver}
      onDragLeave={handlePanelDragLeave}
      onDrop={handlePanelDrop}
    >
      {historyDiscarded && (
        <div className="terminal-history-notice" role="status">
          Older terminal lines were discarded.
          <button type="button" onClick={() => { setHistoryDiscarded(false); terminalRef.current?.focus(); }} aria-label="Dismiss discarded history notice">×</button>
        </div>
      )}
      {recoveredDraft && (
        <div className="terminal-history-notice terminal-recovered-draft" role="status" aria-label="Unsent draft recovered">
          <div className="terminal-recovered-draft-body">
            <span>
              {recoveredDraftRestored
                ? 'Restored into the prompt. This copy is kept until you send it:'
                : 'This task was closed while you were writing. Your unsent text:'}
            </span>
            <pre className="terminal-recovered-draft-text">{recoveredDraft.text}</pre>
          </div>
          <div className="terminal-recovered-draft-actions">
            <button type="button" onClick={restoreRecoveredDraft}>
              {recoveredDraftRestored ? 'Restore again' : 'Restore into prompt'}
            </button>
            <button type="button" onClick={() => { void copyRecoveredDraft(); }}>Copy</button>
            <button type="button" onClick={dismissRecoveredDraft} aria-label="Dismiss recovered draft">×</button>
          </div>
        </div>
      )}
      {streamState.inputDeliveryUncertain && (
        <div className="terminal-history-notice" role="status">
          Input delivery is uncertain. Check the agent before resending; input is not replayed automatically.
          <button type="button" aria-label="Dismiss input delivery warning" onClick={() => {
            controllerRef.current?.dismissInputWarning(); terminalRef.current?.focus();
          }}>×</button>
        </div>
      )}
      {searchOpen && (
        <form
          className="terminal-search"
          role="search"
          aria-label="Search terminal scrollback"
          onSubmit={(e) => {
            e.preventDefault();
            runSearch(searchTerm, 'next');
          }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <input
            ref={searchInputRef}
            value={searchTerm}
            placeholder="Find scrollback"
            aria-label="Search terminal scrollback"
            onChange={(e) => {
              const nextTerm = e.target.value;
              setSearchTerm(nextTerm);
              runSearch(nextTerm, 'next', true);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                closeSearch();
              } else if (e.key === 'Enter' && e.shiftKey) {
                e.preventDefault();
                runSearch(searchTerm, 'previous');
              }
            }}
          />
          <span className="terminal-search-status" aria-live="polite">
            {searchStatus}
          </span>
          <button
            type="button"
            className="terminal-search-btn"
            onClick={() => runSearch(searchTerm, 'previous')}
            title="Previous match"
            aria-label="Previous match"
          >
            Previous
          </button>
          <button
            type="submit"
            className="terminal-search-btn"
            title="Next match"
            aria-label="Next match"
          >
            Next
          </button>
          <button
            type="button"
            className="terminal-search-btn terminal-search-close"
            onClick={closeSearch}
            title="Close search"
            aria-label="Close search"
          >
            &times;
          </button>
        </form>
      )}
      {noticeHistoryAvailable && (
        // Inline flex strip (I-01): sits above xterm so it never occludes live
        // terminal lines. Without this action the full ring is unreachable.
        <div className="terminal-inline-notice" role="status" data-testid="terminal-history-available">
          <span className="terminal-inline-notice__lead">
            <span className="terminal-inline-notice__dot" aria-hidden="true" />
            <span>Earlier terminal output is not loaded.</span>
          </span>
          <button
            type="button"
            className="terminal-inline-notice__btn"
            disabled={attachPending}
            onClick={() => {
              controllerRef.current?.requestHistory();
              terminalRef.current?.focus();
            }}
          >
            Load earlier output
          </button>
        </div>
      )}
      {noticeApproximate && !noticeHistoryAvailable && (
        <div className="terminal-inline-notice terminal-inline-notice--muted" role="status" data-testid="terminal-history-unavailable">
          <span className="terminal-inline-notice__lead">
            <span className="terminal-inline-notice__dot" aria-hidden="true" />
            <span>Some earlier terminal output is unavailable.</span>
          </span>
        </div>
      )}
      <div
        className={`terminal-xterm${usesAbsoluteTuiGeometry(agentType) ? ' terminal-xterm--absolute-tui' : ''}`}
        ref={containerRef}
      />
      {attachPending && (
        <div
          className={`terminal-attach-pending${streamState.kind === 'negotiating' || streamState.kind === 'seeding' ? '' : ' terminal-attach-notice'}`}
          role="status"
          aria-live="polite"
          data-testid="terminal-attach-pending"
        >
          {streamState.kind === 'negotiating' ? 'Connecting to session…'
            : streamState.kind === 'seeding' ? 'Preparing terminal — input paused…'
              : streamState.kind === 'lagged' ? 'Terminal view fell behind. Only this view was disconnected.'
                : streamState.kind === 'continuity-unavailable' ? 'Some output could not be recovered. Start a new view to continue.'
                  : streamState.kind === 'incompatible'
                    ? (streamState.reason === 'terminal protocol unavailable' || streamState.reason === 'terminal hello timed out'
                      ? 'This page cannot speak the live terminal protocol. Reload the page, or start a new view.'
                      : 'The terminal view lost sync. Start a new view — reloading the page usually will not help.')
                    : streamState.kind === 'access-denied' ? 'Terminal access denied.'
                      : streamState.kind === 'ended' ? 'Session ended.'
                        : streamState.kind === 'suspended' ? 'Terminal view paused while this tab is hidden.'
                          : streamState.kind === 'unavailable' && streamState.reason === 'current terminal screen unavailable'
                            ? 'Current terminal screen unavailable. Preview only; input is paused.'
                            : 'Terminal connection unavailable.'}
          {(streamState.kind === 'lagged' || streamState.kind === 'continuity-unavailable'
            || streamState.kind === 'unavailable' || streamState.kind === 'incompatible') && (
            <button type="button" onClick={() => {
              controllerRef.current?.retry(
                streamState.kind === 'continuity-unavailable'
                || streamState.kind === 'incompatible'
                || !continuityRef.current.cursor,
              );
              terminalRef.current?.focus();
            }}>
              {streamState.kind === 'continuity-unavailable' || streamState.kind === 'incompatible'
                || !continuityRef.current.cursor ? 'Start a new view' : 'Reconnect terminal'}
            </button>
          )}
          {streamState.kind === 'incompatible'
            && (streamState.reason === 'terminal protocol unavailable' || streamState.reason === 'terminal hello timed out')
            && <button type="button" onClick={() => window.location.reload()}>Reload Kookr</button>}
        </div>
      )}
      {!tmuxName && <div className="terminal-attach-pending terminal-attach-notice" role="status">Select an agent to view its terminal.</div>}
      {dropActive && (
        <div className="terminal-drop-overlay" aria-hidden="true" data-testid="terminal-drop-overlay">
          Drop image to attach it to this agent
        </div>
      )}
      {/* Always mounted: a live region inserted together with its text is not
          reliably announced, so the region stays and only its content changes. */}
      <div role="status" aria-live="polite" data-testid="terminal-image-notice-region">
        {imageNotice && (
          <div
            className={`terminal-attach-pending terminal-image-notice${imageNotice.busy ? '' : ' terminal-attach-notice'}`}
            data-testid="terminal-image-notice"
          >
            <span>{imageNotice.text}</span>
            {!imageNotice.busy && (
              <button
                type="button"
                aria-label="Dismiss image notice"
                onClick={() => { showImageNotice(null); terminalRef.current?.focus(); }}
              >
                ×
              </button>
            )}
          </div>
        )}
      </div>
      {jumpLatest.visible && (
        <button
          type="button"
          className="terminal-search-btn"
          onClick={handleJumpToLatest}
          aria-label={`${jumpLatest.lines} new ${jumpLatest.lines === 1 ? 'line' : 'lines'}, jump to latest`}
          style={{
            position: 'absolute',
            right: 12,
            bottom: 12,
            zIndex: 45,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            height: 28,
            padding: '0 10px',
            background: 'rgba(15, 17, 23, 0.96)',
            border: '1px solid var(--border)',
            borderRadius: 999,
            color: 'var(--text-bright)',
            boxShadow: '0 8px 18px rgba(0, 0, 0, 0.35)',
          }}
        >
          <span aria-hidden="true">⌄</span>
          {jumpLatest.lines} new {jumpLatest.lines === 1 ? 'line' : 'lines'}, jump to latest
        </button>
      )}
      {menu && (
        // Plain popover, not role="menu". The full ARIA menu pattern requires
        // focus trapping, arrow-key navigation, and keyboard-open support
        // that this minimal popover does not provide. Using plain <button>
        // elements here keeps the DOM honest: they are reachable via Tab and
        // activate via Enter/Space/click.
        <div
          className="terminal-context-menu"
          style={{ left: menu.x, top: menu.y }}
          onMouseDown={(e) => e.stopPropagation()}
          aria-label="Terminal actions"
        >
          <button
            type="button"
            disabled={!menu.hasSelection}
            onClick={handleCopy}
          >
            Copy
          </button>
          {!isViewerCached() && (
            <button type="button" disabled={!menu.hasSelection} onClick={handleAskLucy} data-testid="terminal-ask-lucy">
              Ask Lucy about selection
            </button>
          )}
          <button type="button" onClick={handlePaste}>
            Paste
          </button>
          <button
            type="button"
            onClick={handlePasteRaw}
            title="Paste raw bytes — newlines submit as Enter (shell workflows)"
          >
            Paste raw
          </button>
        </div>
      )}
    </div>
  );
});
