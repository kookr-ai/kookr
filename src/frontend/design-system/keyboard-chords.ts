/**
 * Canonical collision-free keyboard chord map for the Kookr shell (I-04 / I-08).
 *
 * Centralises every global `g`-leader navigation chord, global modifier chord,
 * contextual key, banned legacy binding, editable-target guard, and the strict
 * 7-tier Escape priority stack so every surface resolves keys identically.
 */

export type NavChordTarget =
  | 'inbox'
  | 'tasks'
  | 'prs'
  | 'verify'
  | 'schedules'
  | 'insights'
  | 'system'
  | 'next-needs-you';

export interface GNavChordDef {
  /** Second key pressed after the `g` leader (lowercase). */
  key: string;
  /** Human-readable chord hint (e.g. "g h"). */
  chord: string;
  /** Full accessible label (e.g. "Inbox"). */
  label: string;
  /** Compact label for the Command Bus chord grid (e.g. "Sched"). */
  shortLabel: string;
  /** Route or action target activated by this chord. */
  target: NavChordTarget;
}

export interface GlobalChordDef {
  id:
    | 'command-bus'
    | 'launch-drawer'
    | 'zen-focus'
    | 'next-task'
    | 'prev-task'
    | 'quick-peek'
    | 'multi-select'
    | 'stop-kill'
    | 'submit'
    | 'launch-keep-open';
  chord: string;
  label: string;
  description: string;
}

export interface KeyboardEventLike {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

/**
 * Global two-key navigation chords prefixed by `g`.
 * Keep these strictly single-letter, lowercase, and unique.
 */
export const G_NAV_CHORDS: readonly GNavChordDef[] = [
  { key: 'h', chord: 'g h', label: 'Inbox', shortLabel: 'Inbox', target: 'inbox' },
  { key: 't', chord: 'g t', label: 'Tasks', shortLabel: 'Tasks', target: 'tasks' },
  { key: 'r', chord: 'g r', label: 'Fleet PR Queue', shortLabel: 'PRs', target: 'prs' },
  { key: 'v', chord: 'g v', label: 'Unverified Receipts', shortLabel: 'Verify', target: 'verify' },
  { key: 's', chord: 'g s', label: 'Schedules', shortLabel: 'Sched', target: 'schedules' },
  { key: 'i', chord: 'g i', label: 'Insights', shortLabel: 'Insights', target: 'insights' },
  { key: 'd', chord: 'g d', label: 'System', shortLabel: 'System', target: 'system' },
  { key: 'n', chord: 'g n', label: 'Next Needs You', shortLabel: 'Next', target: 'next-needs-you' },
] as const;

/**
 * Subset shown in the Command Bus footer chord grid (matches I-04 layout).
 */
export const COMMAND_BUS_CHORD_GRID: readonly GNavChordDef[] = G_NAV_CHORDS.slice(0, 6);

/**
 * Global modifier and universal contextual chords.
 * Multi-select is plain `x`; destructive stop/kill requires Ctrl/Cmd+Shift+Backspace
 * plus confirmation. `Shift+X` is explicitly banned (see {@link isBannedKillChord}).
 */
export const GLOBAL_CHORDS: readonly GlobalChordDef[] = [
  { id: 'command-bus', chord: 'Ctrl+K', label: 'Command Bus', description: 'Open scoped command palette' },
  { id: 'launch-drawer', chord: 'Alt+L', label: 'Launch Drawer', description: 'Open quick-launch drawer' },
  { id: 'zen-focus', chord: 'Alt+T', label: 'Zen Terminal Focus', description: 'Toggle distraction-free terminal focus' },
  { id: 'next-task', chord: 'Alt+J', label: 'Next Task', description: 'Cycle forward through fleet tasks' },
  { id: 'prev-task', chord: 'Alt+K', label: 'Previous Task', description: 'Cycle backward through fleet tasks' },
  { id: 'quick-peek', chord: 'Space', label: 'Quick-Peek', description: 'Toggle anchored quick-peek preview' },
  { id: 'multi-select', chord: 'x', label: 'Multi-select', description: 'Toggle selection on the focused card (never kills)' },
  { id: 'stop-kill', chord: 'Ctrl+Shift+Backspace', label: 'Stop / Kill', description: 'Stop or kill selected task (opens confirm dialog)' },
  { id: 'submit', chord: 'Cmd+Enter', label: 'Submit', description: 'Submit active form or launch task' },
  { id: 'launch-keep-open', chord: 'Cmd+Shift+Enter', label: 'Launch & Keep Open', description: 'Launch task and keep drawer open' },
] as const;

/** Window after pressing `g` during which the follow-up navigation key is accepted. */
export const G_CHORD_TIMEOUT_MS = 900;

/** Lookup map for `g <key>` chords indexed by lowercase letter. */
const G_NAV_BY_KEY: ReadonlyMap<string, GNavChordDef> = new Map(
  G_NAV_CHORDS.map((entry) => [entry.key, entry]),
);

/**
 * Resolve a follow-up key after the `g` leader. Returns `null` for unknown keys
 * or when any modifier key is held.
 */
export function resolveGNavChord(event: KeyboardEventLike): GNavChordDef | null {
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return null;
  const letter = event.key.toLowerCase();
  if (letter.length !== 1) return null;
  return G_NAV_BY_KEY.get(letter) ?? null;
}

/** Lookup a `g <key>` chord definition by its target route/action. */
export function getGNavChordForTarget(target: NavChordTarget): GNavChordDef | undefined {
  return G_NAV_CHORDS.find((entry) => entry.target === target);
}

/** True when the event is an unmodified `g` key that starts a navigation chord. */
export function isGLeaderKey(event: KeyboardEventLike): boolean {
  return (
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === 'g'
  );
}

/**
 * Guard rail against accidentally binding destructive kill to `Shift+X`.
 * Returns `true` whenever a keyboard event represents `Shift+X` without
 * Ctrl/Meta/Alt modifiers so callers can explicitly ignore or reject it.
 */
export function isBannedKillChord(event: KeyboardEventLike): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  const isX = event.key.toLowerCase() === 'x' || event.code === 'KeyX';
  if (!isX) return false;
  return Boolean(event.shiftKey) || event.key === 'X';
}

/** True for `Ctrl/Cmd+Shift+Backspace`, the sole destructive stop/kill chord (with confirm). */
export function isStopKillChord(event: KeyboardEventLike): boolean {
  const hasPrimaryModifier = Boolean(event.ctrlKey) || Boolean(event.metaKey);
  return (
    hasPrimaryModifier &&
    Boolean(event.shiftKey) &&
    !event.altKey &&
    (event.key === 'Backspace' || event.code === 'Backspace')
  );
}

/** True for `Ctrl+K` / `Cmd+K` opening the scoped Command Bus. */
export function isCommandBusChord(event: KeyboardEventLike): boolean {
  const hasPrimaryModifier = Boolean(event.ctrlKey) || Boolean(event.metaKey);
  return (
    hasPrimaryModifier &&
    !event.altKey &&
    !event.shiftKey &&
    (event.key.toLowerCase() === 'k' || event.code === 'KeyK')
  );
}

/** True for `Alt+L` opening the non-blocking Launch Drawer. */
export function isLaunchDrawerChord(event: KeyboardEventLike): boolean {
  return (
    Boolean(event.altKey) &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    (event.key.toLowerCase() === 'l' || event.code === 'KeyL')
  );
}

/** True for `Alt+T` toggling Zen Terminal Focus mode. */
export function isZenFocusChord(event: KeyboardEventLike): boolean {
  return (
    Boolean(event.altKey) &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    (event.key.toLowerCase() === 't' || event.code === 'KeyT')
  );
}

/** Returns `'next'` for `Alt+J`, `'prev'` for `Alt+K`, or `null` otherwise. */
export function resolveCycleFleetChord(event: KeyboardEventLike): 'next' | 'prev' | null {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null;
  const key = event.key.toLowerCase();
  if (key === 'j' || event.code === 'KeyJ') return 'next';
  if (key === 'k' || event.code === 'KeyK') return 'prev';
  return null;
}

/** True for unmodified lowercase `x` (card multi-select toggle; never kills). */
export function isMultiSelectToggleKey(event: KeyboardEventLike): boolean {
  return (
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.shiftKey &&
    event.key === 'x'
  );
}

/** True for unmodified `Space` (toggles anchored quick-peek outside editable targets). */
export function isQuickPeekKey(event: KeyboardEventLike): boolean {
  return (
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.shiftKey &&
    (event.key === ' ' || event.code === 'Space')
  );
}

interface EditableElementLike {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => Element | null;
  classList?: { contains?: (name: string) => boolean };
}

/**
 * Returns `true` when keyboard focus is inside an editable control or xterm
 * terminal where single-key and `g` navigation chords must stay silent.
 */
export function isEditableTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as EditableElementLike;
  const tag = el.tagName?.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable === true) return true;

  if (typeof el.getAttribute === 'function') {
    const ce = el.getAttribute('contenteditable');
    if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true;
  }

  if (typeof el.closest === 'function') {
    const nearestCe = el.closest('[contenteditable]');
    if (nearestCe) {
      const value = nearestCe.getAttribute('contenteditable');
      if (value === '' || value === 'true' || value === 'plaintext-only') return true;
    }
    if (el.closest('.xterm, .xterm-helper-textarea')) return true;
  }

  if (el.classList?.contains?.('xterm') || el.classList?.contains?.('xterm-helper-textarea')) {
    return true;
  }

  return false;
}

/**
 * Strict 7-tier Escape priority stack. Pressing Escape closes or unwinds
 * exactly one layer per keypress, from highest priority (modal) down to
 * letting the event pass through to xterm.
 */
export type EscapeLayer =
  | 'modal'
  | 'drawer'
  | 'palette'
  | 'peek'
  | 'clear-selection'
  | 'blur-composer'
  | 'terminal-passthrough';

export const ESCAPE_PRIORITY_ORDER: readonly EscapeLayer[] = [
  'modal',
  'drawer',
  'palette',
  'peek',
  'clear-selection',
  'blur-composer',
  'terminal-passthrough',
] as const;

export interface EscapeStackState {
  modalOpen?: boolean;
  drawerOpen?: boolean;
  paletteOpen?: boolean;
  peekOpen?: boolean;
  hasSelection?: boolean;
  composerFocused?: boolean;
  terminalFocused?: boolean;
}

/** Return the single highest-priority layer that Escape should handle right now. */
export function resolveEscapeLayer(state: EscapeStackState): EscapeLayer {
  if (state.modalOpen) return 'modal';
  if (state.drawerOpen) return 'drawer';
  if (state.paletteOpen) return 'palette';
  if (state.peekOpen) return 'peek';
  if (state.hasSelection) return 'clear-selection';
  if (state.composerFocused) return 'blur-composer';
  return 'terminal-passthrough';
}

/**
 * Verify that the canonical chord map has zero duplicate `g` keys or targets
 * and zero normalized collisions across global modifier chords.
 */
export function findCanonicalChordConflicts(): string[] {
  const conflicts: string[] = [];
  const seenGKeys = new Map<string, NavChordTarget>();
  const seenTargets = new Map<NavChordTarget, string>();

  for (const entry of G_NAV_CHORDS) {
    if (seenGKeys.has(entry.key)) {
      conflicts.push(`Duplicate g-chord key "${entry.key}" (${seenGKeys.get(entry.key)} vs ${entry.target})`);
    } else {
      seenGKeys.set(entry.key, entry.target);
    }
    if (seenTargets.has(entry.target)) {
      conflicts.push(`Duplicate g-chord target "${entry.target}" (${seenTargets.get(entry.target)} vs ${entry.key})`);
    } else {
      seenTargets.set(entry.target, entry.key);
    }
  }

  const seenGlobal = new Map<string, string>();
  for (const entry of GLOBAL_CHORDS) {
    const normalized = entry.chord.toLowerCase();
    if (normalized === 'shift+x') {
      conflicts.push(`Banned kill chord "${entry.chord}" registered on "${entry.id}"`);
    }
    if (seenGlobal.has(normalized)) {
      conflicts.push(`Duplicate global chord "${entry.chord}" (${seenGlobal.get(normalized)} vs ${entry.id})`);
    } else {
      seenGlobal.set(normalized, entry.id);
    }
  }

  return conflicts;
}

export interface GChordController {
  /** Feed a keydown event; returns the matched target when a chord completes. */
  handleKeyDown: (event: KeyboardEventLike & { target?: EventTarget | null }, nowMs?: number) => NavChordTarget | null;
  /** True while waiting for the second key after `g`. */
  isArmed: (nowMs?: number) => boolean;
  /** Cancel any pending `g` leader immediately. */
  reset: () => void;
}

/**
 * Stateful `g <key>` chord tracker with automatic timeout and editable-target
 * suppression so shells and tests share one predictable state machine.
 */
export function createGChordController(timeoutMs = G_CHORD_TIMEOUT_MS): GChordController {
  let armedAtMs: number | null = null;

  const isArmed = (nowMs = Date.now()): boolean => {
    if (armedAtMs === null) return false;
    if (nowMs - armedAtMs > timeoutMs) {
      armedAtMs = null;
      return false;
    }
    return true;
  };

  return {
    handleKeyDown(event, nowMs = Date.now()) {
      if (isEditableTarget(event.target)) {
        armedAtMs = null;
        return null;
      }
      if (isBannedKillChord(event)) {
        armedAtMs = null;
        return null;
      }
      if (isArmed(nowMs)) {
        const match = resolveGNavChord(event);
        armedAtMs = null;
        if (match) return match.target;
      }
      if (isGLeaderKey(event)) {
        armedAtMs = nowMs;
      } else {
        armedAtMs = null;
      }
      return null;
    },
    isArmed,
    reset() {
      armedAtMs = null;
    },
  };
}
