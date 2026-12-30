import { describe, expect, test } from 'vitest';
import {
  CHORD_CONFLICT_MAP,
  COMMAND_BUS_CHORD_GRID,
  EDITABLE_SUPPRESSION_RULE,
  ESCAPE_PRIORITY_ORDER,
  G_CHORD_TIMEOUT_MS,
  G_NAV_CHORDS,
  createGChordController,
  findCanonicalChordConflicts,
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
