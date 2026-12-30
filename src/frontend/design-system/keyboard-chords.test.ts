import { describe, expect, test } from 'vitest';
import {
  CHORD_CONFLICT_MAP,
  COMMAND_BUS_CHORD_GRID,
  EDITABLE_SUPPRESSION_RULE,
  ESCAPE_PRIORITY_ORDER,
  G_CHORD_TIMEOUT_MS,
  G_NAV_CHORDS,
  SCOPED_CHORD_REGISTRY,
  createGChordController,
  findCanonicalChordConflicts,
  findScopedChordConflicts,
  getGNavChordForTarget,
  isAnyGChordArmed,
  isBannedKillChord,
  isCommandBusChord,
  isEditableTarget,
  isLaunchDrawerChord,
  isMultiSelectToggleKey,
  isQuickPeekKey,
  isStopKillChord,
  isZenFocusChord,
  resolveCycleFleetChord,
  resolveEscapeLayer,
  resolveGNavChord,
} from './keyboard-chords.js';

describe('canonical keyboard chord map', () => {
  test('has zero collisions across g-nav and global chords', () => {
    expect(findCanonicalChordConflicts()).toEqual([]);
  });

  test('exports a conflict-free SCOPED_CHORD_REGISTRY derived from canonical maps', () => {
    expect(findScopedChordConflicts()).toEqual([]);
    const ids = new Set(SCOPED_CHORD_REGISTRY.map((entry) => entry.id));
    for (const nav of G_NAV_CHORDS) {
      expect(ids.has(`g-nav-${nav.key}`)).toBe(true);
    }
    expect(ids.has('command-bus')).toBe(true);
    expect(ids.has('stop-kill')).toBe(true);
    expect(ids.has('modal-escape')).toBe(true);
    expect(ids.has('terminal-escape-passthrough')).toBe(true);

    // Detector rejects duplicate (scope, chord), banned Shift+X, and plain single-key input/terminal chords.
    expect(findScopedChordConflicts([
      { id: 'a', scope: 'list', chord: 'r', label: 'A', action: 'A', priority: 1, suppressedInEditable: true },
      { id: 'b', scope: 'list', chord: 'R', label: 'B', action: 'B', priority: 1, suppressedInEditable: true },
    ])).toHaveLength(1);
    expect(findScopedChordConflicts([
      { id: 'ban', scope: 'global', chord: 'Shift+X', label: 'Kill', action: 'Kill', priority: 1, suppressedInEditable: true },
    ])).toHaveLength(1);
    expect(findScopedChordConflicts([
      { id: 'inp', scope: 'input', chord: 'j', label: 'Down', action: 'Down', priority: 1, suppressedInEditable: false },
      { id: 'term', scope: 'terminal', chord: 'Space', label: 'Peek', action: 'Peek', priority: 1, suppressedInEditable: false },
    ])).toHaveLength(2);

    const zenGlobal = SCOPED_CHORD_REGISTRY.find((entry) => entry.scope === 'global' && entry.chord === 'Alt+T');
    const zenTerminal = SCOPED_CHORD_REGISTRY.find((entry) => entry.id === 'terminal-zen-focus');
    expect(zenGlobal?.suppressedInEditable).toBe(false);
    expect(zenTerminal?.suppressedInEditable).toBe(false);
  });

  test('covers every canonical g-nav chord and exposes all 8 in the Command Bus grid', () => {
    expect(G_NAV_CHORDS.map((c) => `${c.chord}:${c.target}`)).toEqual([
      'g h:inbox',
      'g t:tasks',
      'g r:prs',
      'g v:verify',
      'g s:schedules',
      'g i:insights',
      'g d:system',
      'g n:next-needs-you',
    ]);
    expect(COMMAND_BUS_CHORD_GRID).toHaveLength(8);
    expect(COMMAND_BUS_CHORD_GRID).toEqual(G_NAV_CHORDS);
    expect(getGNavChordForTarget('insights')?.chord).toBe('g i');
    expect(getGNavChordForTarget('system')?.chord).toBe('g d');
    expect(getGNavChordForTarget('next-needs-you')?.chord).toBe('g n');
  });

  test('exports canonical CHORD_CONFLICT_MAP across Global, Inbox, Finished, and Unverified', () => {
    const byScope = (scope: string) => CHORD_CONFLICT_MAP.filter((entry) => entry.scope === scope);
    const globalChords = byScope('Global').map((e) => e.chord);
    expect(globalChords).toContain('Ctrl+K');
    expect(globalChords).toContain('Alt+L');
    expect(globalChords).toContain('Ctrl+Shift+Backspace');
    expect(globalChords).toContain('Esc');
    for (const nav of G_NAV_CHORDS) {
      expect(globalChords).toContain(nav.chord);
    }
    expect(byScope('Inbox').map((e) => e.chord)).toEqual(['j / k', 'x', 'Enter']);
    expect(byScope('Finished').map((e) => e.chord)).toEqual(['x', 'o', 'm', 'c', 't', 'w']);
    expect(byScope('Unverified').map((e) => e.chord)).toEqual(['v', 'r', 'f']);
    expect(EDITABLE_SUPPRESSION_RULE).toContain('[role="combobox"]');
    expect(EDITABLE_SUPPRESSION_RULE).toContain('[role="textbox"]');
    expect(EDITABLE_SUPPRESSION_RULE).toContain('.xterm');
  });

  test('bans Shift+X as a kill chord while keeping plain x for multi-select and Ctrl/Cmd+Shift+Backspace for stop/kill', () => {
    expect(isBannedKillChord({ key: 'X', shiftKey: true })).toBe(true);
    expect(isBannedKillChord({ key: 'x', code: 'KeyX', shiftKey: true })).toBe(true);
    expect(isBannedKillChord({ key: 'X' })).toBe(true);
    expect(isBannedKillChord({ key: 'x' })).toBe(false);
    expect(isBannedKillChord({ key: 'X', ctrlKey: true, shiftKey: true })).toBe(false);

    expect(isMultiSelectToggleKey({ key: 'x' })).toBe(true);
    expect(isMultiSelectToggleKey({ key: 'X', shiftKey: true })).toBe(false);
    expect(isMultiSelectToggleKey({ key: 'x', ctrlKey: true })).toBe(false);

    expect(isStopKillChord({ key: 'Backspace', ctrlKey: true, shiftKey: true })).toBe(true);
    expect(isStopKillChord({ key: 'Backspace', metaKey: true, shiftKey: true })).toBe(true);
    expect(isStopKillChord({ key: 'Backspace', ctrlKey: true })).toBe(false);
    expect(isStopKillChord({ key: 'X', shiftKey: true })).toBe(false);
  });

  test('matches global modifier and contextual chords accurately', () => {
    expect(isCommandBusChord({ key: 'k', ctrlKey: true })).toBe(true);
    expect(isCommandBusChord({ key: 'k', metaKey: true })).toBe(true);
    expect(isCommandBusChord({ key: 'k', altKey: true })).toBe(false);

    expect(isLaunchDrawerChord({ key: 'l', altKey: true })).toBe(true);
    expect(isLaunchDrawerChord({ key: 'l', metaKey: true, ctrlKey: true })).toBe(true);
    expect(isLaunchDrawerChord({ key: 'l', metaKey: true })).toBe(false);
    expect(isLaunchDrawerChord({ key: 'l', ctrlKey: true })).toBe(false);
    expect(isLaunchDrawerChord({ key: 'l', altKey: true, shiftKey: true })).toBe(false);
    expect(isLaunchDrawerChord({ key: 'l', metaKey: true, ctrlKey: true, shiftKey: true })).toBe(false);

    expect(isZenFocusChord({ key: 't', altKey: true })).toBe(true);
    expect(resolveCycleFleetChord({ key: 'j', altKey: true })).toBe('next');
    expect(resolveCycleFleetChord({ key: 'k', altKey: true })).toBe('prev');
    expect(resolveCycleFleetChord({ key: 'j' })).toBeNull();

    expect(isQuickPeekKey({ key: ' ' })).toBe(true);
    expect(isQuickPeekKey({ key: ' ', ctrlKey: true })).toBe(false);

    expect(resolveGNavChord({ key: 'h' })?.target).toBe('inbox');
    expect(resolveGNavChord({ key: 'h', ctrlKey: true })).toBeNull();
    expect(resolveGNavChord({ key: 'z' })).toBeNull();
  });
});

describe('isEditableTarget', () => {
  test('blocks single-key and g chords inside inputs, textareas, contenteditable, and xterm', () => {
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget({ tagName: 'DIV' } as unknown as EventTarget)).toBe(false);
    expect(isEditableTarget({ tagName: 'INPUT' } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: 'textarea' } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: 'SELECT' } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: true } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({
      tagName: 'DIV',
      getAttribute: (name: string) => (name === 'contenteditable' ? 'true' : null),
    } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({
      tagName: 'TEXTAREA',
      closest: (sel: string) => (sel.includes('.xterm') ? ({} as Element) : null),
    } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({
      tagName: 'DIV',
      closest: (sel: string) => (sel.includes('.xterm') ? ({} as Element) : null),
    } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({
      tagName: 'DIV',
      closest: (sel: string) =>
        sel === '[contenteditable]'
          ? ({ getAttribute: () => 'false' } as unknown as Element)
          : null,
    } as unknown as EventTarget)).toBe(false);
    expect(isEditableTarget({
      tagName: 'DIV',
      getAttribute: (name: string) => (name === 'role' ? 'combobox' : null),
    } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({
      tagName: 'DIV',
      getAttribute: (name: string) => (name === 'role' ? 'textbox' : null),
    } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({
      tagName: 'SPAN',
      closest: (sel: string) => (sel.includes('[role="combobox"]') ? ({} as Element) : null),
    } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({
      tagName: 'SPAN',
      closest: (sel: string) => (sel.includes('.terminal-xterm') ? ({} as Element) : null),
    } as unknown as EventTarget)).toBe(true);
  });
});

describe('createGChordController', () => {
  test('resolves g <key> within the timeout window and suppresses editable targets and expiry', () => {
    const ctrl = createGChordController(G_CHORD_TIMEOUT_MS);
    expect(ctrl.handleKeyDown({ key: 'g' }, 1000)).toBeNull();
    expect(ctrl.isArmed(1200)).toBe(true);
    expect(isAnyGChordArmed(1200)).toBe(true);
    expect(ctrl.handleKeyDown({ key: 'r' }, 1200)).toBe('prs');
    expect(ctrl.isArmed(1250)).toBe(false);
    expect(isAnyGChordArmed(1250)).toBe(false);

    // Timeout expires armed leader
    expect(ctrl.handleKeyDown({ key: 'g' }, 2000)).toBeNull();
    expect(ctrl.handleKeyDown({ key: 't' }, 2000 + G_CHORD_TIMEOUT_MS + 10)).toBeNull();

    // Editable target disarms immediately
    expect(ctrl.handleKeyDown({ key: 'g' }, 4000)).toBeNull();
    expect(ctrl.handleKeyDown({ key: 't', target: { tagName: 'INPUT' } as unknown as EventTarget }, 4100)).toBeNull();
    expect(ctrl.isArmed(4150)).toBe(false);

    // Banned Shift+X disarms and never fires
    expect(ctrl.handleKeyDown({ key: 'g' }, 5000)).toBeNull();
    expect(ctrl.handleKeyDown({ key: 'X', shiftKey: true }, 5100)).toBeNull();
    expect(ctrl.isArmed(5150)).toBe(false);
  });

  test('suppresses g-leader and follow-up chords across every editable and terminal target kind', () => {
    const editableTargets: Array<[string, EventTarget]> = [
      ['input', { tagName: 'INPUT' } as unknown as EventTarget],
      ['textarea', { tagName: 'TEXTAREA' } as unknown as EventTarget],
      ['select', { tagName: 'SELECT' } as unknown as EventTarget],
      ['role=combobox', { tagName: 'DIV', getAttribute: (n: string) => (n === 'role' ? 'combobox' : null) } as unknown as EventTarget],
      ['role=textbox', { tagName: 'DIV', getAttribute: (n: string) => (n === 'role' ? 'textbox' : null) } as unknown as EventTarget],
      ['contenteditable', { tagName: 'DIV', getAttribute: (n: string) => (n === 'contenteditable' ? 'true' : null) } as unknown as EventTarget],
      ['.xterm', { tagName: 'DIV', classList: { contains: (c: string) => c === 'xterm' } } as unknown as EventTarget],
      ['.terminal-xterm', { tagName: 'DIV', classList: { contains: (c: string) => c === 'terminal-xterm' } } as unknown as EventTarget],
    ];

    const ctrl = createGChordController(G_CHORD_TIMEOUT_MS);
    for (const [, target] of editableTargets) {
      // Pressing `g` inside an editable target never arms the leader.
      expect(ctrl.handleKeyDown({ key: 'g', target }, 1000)).toBeNull();
      expect(ctrl.isArmed(1050)).toBe(false);
      expect(isAnyGChordArmed(1050)).toBe(false);

      // Arming outside and pressing the follow-up key inside disarms without navigating.
      expect(ctrl.handleKeyDown({ key: 'g' }, 2000)).toBeNull();
      expect(ctrl.isArmed(2050)).toBe(true);
      expect(ctrl.handleKeyDown({ key: 'r', target }, 2100)).toBeNull();
      expect(ctrl.isArmed(2150)).toBe(false);
    }
  });
});

describe('resolveEscapeLayer (7-tier priority stack)', () => {
  test('matches the canonical priority order from modal down to terminal-passthrough', () => {
    expect(ESCAPE_PRIORITY_ORDER).toEqual([
      'modal',
      'drawer',
      'palette',
      'peek',
      'clear-selection',
      'blur-composer',
      'terminal-passthrough',
    ]);

    expect(resolveEscapeLayer({
      modalOpen: true,
      drawerOpen: true,
      paletteOpen: true,
      peekOpen: true,
      hasSelection: true,
      composerFocused: true,
      terminalFocused: true,
    })).toBe('modal');
    expect(resolveEscapeLayer({
      drawerOpen: true,
      paletteOpen: true,
      peekOpen: true,
      hasSelection: true,
      composerFocused: true,
    })).toBe('drawer');
    expect(resolveEscapeLayer({
      paletteOpen: true,
      peekOpen: true,
      hasSelection: true,
      composerFocused: true,
    })).toBe('palette');
    expect(resolveEscapeLayer({
      peekOpen: true,
      hasSelection: true,
      composerFocused: true,
    })).toBe('peek');
    expect(resolveEscapeLayer({
      hasSelection: true,
      composerFocused: true,
    })).toBe('clear-selection');
    expect(resolveEscapeLayer({
      composerFocused: true,
      terminalFocused: true,
    })).toBe('blur-composer');
    expect(resolveEscapeLayer({ terminalFocused: true })).toBe('terminal-passthrough');
    expect(resolveEscapeLayer({})).toBe('terminal-passthrough');
  });
});
