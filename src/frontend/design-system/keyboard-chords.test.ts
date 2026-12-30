import { describe, expect, test } from 'vitest';
import {
  COMMAND_BUS_CHORD_GRID,
  ESCAPE_PRIORITY_ORDER,
  G_CHORD_TIMEOUT_MS,
  G_NAV_CHORDS,
  createGChordController,
  findCanonicalChordConflicts,
  getGNavChordForTarget,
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

  test('covers every canonical g-nav chord and exposes the 6-cell Command Bus grid', () => {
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
    expect(COMMAND_BUS_CHORD_GRID).toHaveLength(6);
    expect(getGNavChordForTarget('insights')?.chord).toBe('g i');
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
    expect(isLaunchDrawerChord({ key: 'l', altKey: true, shiftKey: true })).toBe(false);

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
  });
});

describe('createGChordController', () => {
  test('resolves g <key> within the timeout window and suppresses editable targets and expiry', () => {
    const ctrl = createGChordController(G_CHORD_TIMEOUT_MS);
    expect(ctrl.handleKeyDown({ key: 'g' }, 1000)).toBeNull();
    expect(ctrl.isArmed(1200)).toBe(true);
    expect(ctrl.handleKeyDown({ key: 'r' }, 1200)).toBe('prs');
    expect(ctrl.isArmed(1250)).toBe(false);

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
