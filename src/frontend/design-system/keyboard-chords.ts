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
 * All 8 canonical `g` navigation chords shown in the Command Bus footer chord grid.
 */
export const COMMAND_BUS_CHORD_GRID: readonly GNavChordDef[] = G_NAV_CHORDS;

/**
 * Global modifier and universal contextual chords.
 * Multi-select is plain `x`; destructive stop/kill requires Ctrl/Cmd+Shift+Backspace
 * plus confirmation. `Shift+X` is explicitly banned (see {@link isBannedKillChord}).
 */
export const GLOBAL_CHORDS: readonly GlobalChordDef[] = [
  { id: 'command-bus', chord: 'Ctrl+K', label: 'Command Bus', description: 'Open scoped command palette' },
  { id: 'launch-drawer', chord: 'Alt+L', label: 'Launch Drawer', description: 'Open quick-launch drawer (Cmd+Ctrl+L on macOS)' },
  { id: 'zen-focus', chord: 'Alt+T', label: 'Zen Terminal Focus', description: 'Toggle distraction-free terminal focus' },
  { id: 'next-task', chord: 'Alt+J', label: 'Next Task', description: 'Cycle forward through fleet tasks' },
  { id: 'prev-task', chord: 'Alt+K', label: 'Previous Task', description: 'Cycle backward through fleet tasks' },
  { id: 'quick-peek', chord: 'Space', label: 'Quick-Peek', description: 'Toggle anchored quick-peek preview (empty palette input or focused card)' },
  { id: 'multi-select', chord: 'x', label: 'Multi-select', description: 'Toggle selection on the focused card (never kills)' },
  { id: 'stop-kill', chord: 'Ctrl+Shift+Backspace', label: 'Stop / Kill', description: 'Stop or kill selected task (opens confirm dialog)' },
  { id: 'submit', chord: 'Cmd+Enter', label: 'Submit', description: 'Submit active form or launch task' },
  { id: 'launch-keep-open', chord: 'Cmd+Shift+Enter', label: 'Launch & Keep Open', description: 'Launch task and keep drawer open' },
] as const;

export type ChordConflictScope = 'Global' | 'Inbox' | 'Finished' | 'Unverified';

export interface ChordConflictEntry {
  id: string;
  scope: ChordConflictScope;
  chord: string;
  action: string;
  suppressedIn: string;
}

/** Shared editable-target suppression rule rendered in Shortcuts Help. */
export const EDITABLE_SUPPRESSION_RULE =
  'Suppressed in input, textarea, <select>, [role="combobox"], [role="textbox"], [contenteditable], .xterm';

/**
 * Canonical chord-conflict reference table rendered in Help & Shortcuts so every
 * global and view-scoped binding plus its suppression rule lives in one place.
 */
export const CHORD_CONFLICT_MAP: readonly ChordConflictEntry[] = [
  {
    id: 'global-command-bus',
    scope: 'Global',
    chord: 'Ctrl+K',
    action: 'Open scoped Command Bus (Cmd+K on macOS)',
    suppressedIn: 'Always active (including editable fields)',
  },
  {
    id: 'global-launch-drawer',
    scope: 'Global',
    chord: 'Alt+L',
    action: 'Open Quick-Launch Drawer (Cmd+Ctrl+L on macOS; launches highlighted repo in palette)',
    suppressedIn: EDITABLE_SUPPRESSION_RULE,
  },
  ...G_NAV_CHORDS.map((entry): ChordConflictEntry => ({
    id: `global-g-${entry.key}`,
    scope: 'Global',
    chord: entry.chord,
    action: `Navigate to ${entry.label}`,
    suppressedIn: EDITABLE_SUPPRESSION_RULE,
  })),
  {
    id: 'global-stop-kill',
    scope: 'Global',
    chord: 'Ctrl+Shift+Backspace',
    action: 'Stop / Kill selected task (opens confirm dialog; Shift+X is banned)',
    suppressedIn: EDITABLE_SUPPRESSION_RULE,
  },
  {
    id: 'global-esc',
    scope: 'Global',
    chord: 'Esc',
    action: 'Unwind 1 layer: modal → drawer → palette → peek → clear selection → blur composer → terminal',
    suppressedIn: 'Passes through to xterm when no higher layer is open',
  },
  {
    id: 'inbox-nav',
    scope: 'Inbox',
    chord: 'j / k',
    action: 'Move focus down / up (Shift+J / Shift+K extends selection)',
    suppressedIn: EDITABLE_SUPPRESSION_RULE,
  },
  {
    id: 'inbox-select',
    scope: 'Inbox',
    chord: 'x',
    action: 'Toggle multi-select on focused card (Shift+X ignored)',
    suppressedIn: EDITABLE_SUPPRESSION_RULE,
  },
  {
    id: 'inbox-open',
    scope: 'Inbox',
    chord: 'Enter',
    action: 'Open focused inbox item',
    suppressedIn: `${EDITABLE_SUPPRESSION_RULE}, buttons, links`,
  },
  {
    id: 'finished-select',
    scope: 'Finished',
    chord: 'x',
    action: 'Toggle multi-select on focused finished card (Shift+X ignored)',
    suppressedIn: EDITABLE_SUPPRESSION_RULE,
  },
  {
    id: 'finished-pr-open',
    scope: 'Finished',
    chord: 'o',
    action: 'Open focused PR (Fleet PR Queue)',
    suppressedIn: EDITABLE_SUPPRESSION_RULE,
  },
  {
    id: 'finished-pr-merge',
    scope: 'Finished',
    chord: 'm',
    action: 'Merge focused open PR (Fleet PR Queue)',
    suppressedIn: EDITABLE_SUPPRESSION_RULE,
  },
  {
    id: 'finished-pr-close',
    scope: 'Finished',
    chord: 'c',
    action: 'Close open PR or copy PR URL (Fleet PR Queue)',
    suppressedIn: EDITABLE_SUPPRESSION_RULE,
  },
  {
    id: 'finished-pr-t',
    scope: 'Finished',
    chord: 't',
    action: 'Reserved / unassigned in Finished & Fleet PR Queue',
    suppressedIn: EDITABLE_SUPPRESSION_RULE,
  },
  {
    id: 'finished-pr-watch',
    scope: 'Finished',
    chord: 'w',
    action: 'Watch focused PR (Fleet PR Queue)',
    suppressedIn: EDITABLE_SUPPRESSION_RULE,
  },
  {
    id: 'unverified-verify',
    scope: 'Unverified',
    chord: 'v',
    action: 'Verify focused receipt',
    suppressedIn: EDITABLE_SUPPRESSION_RULE,
  },
  {
    id: 'unverified-retry',
    scope: 'Unverified',
    chord: 'r',
    action: 'Retry focused unverified task',
    suppressedIn: EDITABLE_SUPPRESSION_RULE,
  },
  {
    id: 'unverified-flag',
    scope: 'Unverified',
    chord: 'f',
    action: 'Flag focused receipt as hallucination',
    suppressedIn: EDITABLE_SUPPRESSION_RULE,
  },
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

/** True for `Alt+L` (or macOS `Cmd+Ctrl+L`) opening the non-blocking Launch Drawer. */
export function isLaunchDrawerChord(event: KeyboardEventLike): boolean {
  const isL = event.key.toLowerCase() === 'l' || event.code === 'KeyL';
  if (!isL || event.shiftKey) return false;
  const isAltL = Boolean(event.altKey) && !event.ctrlKey && !event.metaKey;
  const isMacCmdCtrlL = Boolean(event.metaKey) && Boolean(event.ctrlKey) && !event.altKey;
  return isAltL || isMacCmdCtrlL;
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
 * Covers native inputs, `<select>`, `[role="combobox"]`, `[role="textbox"]`,
 * `[contenteditable]`, and `.xterm` / `.terminal-xterm` surfaces.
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
    const role = el.getAttribute('role')?.toLowerCase();
    if (role === 'combobox' || role === 'textbox') return true;
  }

  if (typeof el.closest === 'function') {
    const nearestCe = el.closest('[contenteditable]');
    if (nearestCe) {
      const value = nearestCe.getAttribute('contenteditable');
      if (value === '' || value === 'true' || value === 'plaintext-only') return true;
    }
    if (el.closest('[role="combobox"], [role="textbox"]')) return true;
    if (el.closest('.xterm, .xterm-helper-textarea, .terminal-xterm')) return true;
  }

  if (
    el.classList?.contains?.('xterm')
    || el.classList?.contains?.('xterm-helper-textarea')
    || el.classList?.contains?.('terminal-xterm')
  ) {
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

export type ChordScope = 'global' | 'list' | 'terminal' | 'modal' | 'input';

export interface ScopedChordEntry {
  id: string;
  scope: ChordScope;
  chord: string;
  label: string;
  action: string;
  priority: number;
  when?: string;
  suppressedInEditable: boolean;
}

const GLOBAL_CHORD_SCOPE_META: Record<
  GlobalChordDef['id'],
  { scope: ChordScope; priority: number; when?: string; suppressedInEditable: boolean }
> = {
  'command-bus': { scope: 'global', priority: 100, suppressedInEditable: false },
  'launch-drawer': { scope: 'global', priority: 90, suppressedInEditable: true },
  'zen-focus': { scope: 'global', priority: 80, suppressedInEditable: false },
  'next-task': { scope: 'global', priority: 80, suppressedInEditable: true },
  'prev-task': { scope: 'global', priority: 80, suppressedInEditable: true },
  'stop-kill': { scope: 'global', priority: 90, suppressedInEditable: true },
  'quick-peek': {
    scope: 'list',
    priority: 50,
    when: 'focused card or empty Command Bus input',
    suppressedInEditable: true,
  },
  'multi-select': {
    scope: 'list',
    priority: 50,
    when: 'focused card',
    suppressedInEditable: true,
  },
  submit: {
    scope: 'input',
    priority: 70,
    when: 'active form or launch drawer',
    suppressedInEditable: false,
  },
  'launch-keep-open': {
    scope: 'input',
    priority: 70,
    when: 'launch drawer',
    suppressedInEditable: false,
  },
};

function deriveConflictLabel(entry: ChordConflictEntry): string {
  return entry.action.split(' (')[0] ?? entry.action;
}

function buildContextualListEntries(): ScopedChordEntry[] {
  const entries: ScopedChordEntry[] = [];
  for (const conflict of CHORD_CONFLICT_MAP) {
    if (conflict.scope === 'Global') continue;
    // Plain `x` is already registered from GLOBAL_CHORDS ('multi-select').
    if (conflict.chord.toLowerCase() === 'x') continue;
    if (conflict.chord === 'j / k') {
      entries.push(
        {
          id: `${conflict.id}-down`,
          scope: 'list',
          chord: 'j',
          label: 'Move focus down',
          action: 'Move focus down (Shift+J extends selection)',
          priority: 40,
          when: conflict.scope,
          suppressedInEditable: true,
        },
        {
          id: `${conflict.id}-up`,
          scope: 'list',
          chord: 'k',
          label: 'Move focus up',
          action: 'Move focus up (Shift+K extends selection)',
          priority: 40,
          when: conflict.scope,
          suppressedInEditable: true,
        },
      );
      continue;
    }
    entries.push({
      id: conflict.id,
      scope: 'list',
      chord: conflict.chord,
      label: deriveConflictLabel(conflict),
      action: conflict.action,
      priority: 40,
      when: conflict.scope,
      suppressedInEditable: true,
    });
  }
  return entries;
}

const ZEN_FOCUS_CHORD = GLOBAL_CHORDS.find((entry) => entry.id === 'zen-focus');

/**
 * Single-source-of-truth scoped chord registry derived live from
 * `G_NAV_CHORDS`, `GLOBAL_CHORDS`, `CHORD_CONFLICT_MAP`, and `ESCAPE_PRIORITY_ORDER`.
 */
export const SCOPED_CHORD_REGISTRY: readonly ScopedChordEntry[] = [
  ...GLOBAL_CHORDS.map((entry): ScopedChordEntry => {
    const meta = GLOBAL_CHORD_SCOPE_META[entry.id];
    return {
      id: entry.id,
      scope: meta.scope,
      chord: entry.chord,
      label: entry.label,
      action: entry.description,
      priority: meta.priority,
      ...(meta.when ? { when: meta.when } : {}),
      suppressedInEditable: meta.suppressedInEditable,
    };
  }),
  ...G_NAV_CHORDS.map((entry): ScopedChordEntry => ({
    id: `g-nav-${entry.key}`,
    scope: 'global',
    chord: entry.chord,
    label: entry.label,
    action: `Navigate to ${entry.label}`,
    priority: 70,
    suppressedInEditable: true,
  })),
  ...buildContextualListEntries(),
  {
    id: 'modal-escape',
    scope: 'modal',
    chord: 'Esc',
    label: 'Close dialog',
    action: `Unwind highest active layer (${ESCAPE_PRIORITY_ORDER[0]})`,
    priority: 100,
    when: 'modal open',
    suppressedInEditable: false,
  },
  {
    id: 'modal-confirm',
    scope: 'modal',
    chord: 'Enter',
    label: 'Confirm dialog',
    action: 'Confirm or submit active dialog',
    priority: 60,
    when: 'modal open',
    suppressedInEditable: false,
  },
  {
    id: 'terminal-escape-passthrough',
    scope: 'terminal',
    chord: 'Esc',
    label: 'Terminal Escape passthrough',
    action: `Fallback layer (${ESCAPE_PRIORITY_ORDER[ESCAPE_PRIORITY_ORDER.length - 1]}) passes Escape to xterm`,
    priority: 10,
    when: 'xterm focused and no higher layer open',
    suppressedInEditable: false,
  },
  ...(ZEN_FOCUS_CHORD
    ? [
        {
          id: 'terminal-zen-focus',
          scope: 'terminal' as const,
          chord: ZEN_FOCUS_CHORD.chord,
          label: ZEN_FOCUS_CHORD.label,
          action: ZEN_FOCUS_CHORD.description,
          priority: 80,
          when: 'xterm focused',
          suppressedInEditable: false,
        },
      ]
    : []),
] as const;

function normalizeScopedChord(chord: string): string {
  return chord.trim().toLowerCase().replace(/\s*\+\s*/g, '+').replace(/\s+/g, ' ');
}

function isPlainSingleKeyChord(rawChord: string, normalizedChord: string): boolean {
  if (rawChord === ' ' || normalizedChord === 'space') return true;
  return normalizedChord.length === 1;
}

/**
 * Validate a scoped chord registry for:
 *   1. Duplicate normalized `(scope, chord)` bindings.
 *   2. Banned `Shift+X` kill chords.
 *   3. Plain single-key chords left active (`suppressedInEditable: false`)
 *      in `input` or `terminal` scopes.
 */
export function findScopedChordConflicts(
  registry: readonly ScopedChordEntry[] = SCOPED_CHORD_REGISTRY,
): string[] {
  const conflicts: string[] = [];
  const seen = new Map<string, string>();

  for (const entry of registry) {
    const normalized = normalizeScopedChord(entry.chord);
    if (normalized === 'shift+x' || entry.chord.trim() === 'X') {
      conflicts.push(`Banned kill chord "${entry.chord}" registered on "${entry.id}"`);
    }
    if (
      (entry.scope === 'input' || entry.scope === 'terminal')
      && !entry.suppressedInEditable
      && isPlainSingleKeyChord(entry.chord, normalized)
    ) {
      conflicts.push(
        `Plain single-key chord "${entry.chord}" in scope "${entry.scope}" must set suppressedInEditable: true ("${entry.id}")`,
      );
    }
    const key = `${entry.scope}::${normalized}`;
    if (seen.has(key)) {
      conflicts.push(
        `Duplicate (${entry.scope}, "${entry.chord}") chord (${seen.get(key)} vs ${entry.id})`,
      );
    } else {
      seen.set(key, entry.id);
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

let activeGChordWindow: { owner: object; atMs: number; untilMs: number } | null = null;

/**
 * Returns `true` while any `createGChordController` instance is armed for the
 * second key after `g`. Document-level single-key handlers (such as Lucy's
 * desk triage) check this so chords like `g r` bubble cleanly to `window`.
 */
export function isAnyGChordArmed(nowMs = Date.now()): boolean {
  if (!activeGChordWindow) return false;
  return nowMs >= activeGChordWindow.atMs && nowMs <= activeGChordWindow.untilMs;
}

/**
 * Stateful `g <key>` chord tracker with automatic timeout and editable-target
 * suppression so shells and tests share one predictable state machine.
 */
export function createGChordController(timeoutMs = G_CHORD_TIMEOUT_MS): GChordController {
  const owner = {};
  let armedAtMs: number | null = null;

  const disarm = (): void => {
    armedAtMs = null;
    if (activeGChordWindow?.owner === owner) activeGChordWindow = null;
  };

  const isArmed = (nowMs = Date.now()): boolean => {
    if (armedAtMs === null) return false;
    if (nowMs - armedAtMs > timeoutMs) {
      disarm();
      return false;
    }
    return true;
  };

  return {
    handleKeyDown(event, nowMs = Date.now()) {
      if (isEditableTarget(event.target)) {
        disarm();
        return null;
      }
      if (isBannedKillChord(event)) {
        disarm();
        return null;
      }
      if (isArmed(nowMs)) {
        const match = resolveGNavChord(event);
        disarm();
        if (match) return match.target;
      }
      if (isGLeaderKey(event)) {
        armedAtMs = nowMs;
        activeGChordWindow = { owner, atMs: nowMs, untilMs: nowMs + timeoutMs };
      } else {
        disarm();
      }
      return null;
    },
    isArmed,
    reset() {
      disarm();
    },
  };
}
