// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { close as closeOnboardingTour, getSnapshot } from '../store/onboarding-store.js';
import {
  commandPaletteHintKeys,
  getDefaultShortcutBindings,
  resolveShortcutBindings,
} from '../../shared/contracts/shortcut-bindings.js';
import { G_NAV_CHORDS, GLOBAL_CHORDS } from '../design-system/keyboard-chords.js';
import { ShortcutsHelp } from './ShortcutsHelp.js';
import { NARRATED_DEMO_YOUTUBE_URL } from './OnboardingTour.js';
import { GETTING_STARTED_GUIDE_URL } from './OverviewEmptyState.js';

describe('ShortcutsHelp', () => {
  let container: HTMLDivElement;
  let root: Root;
  const bindings = getDefaultShortcutBindings('default');

  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    closeOnboardingTour();
    act(() => root.unmount());
    document.body.innerHTML = '';
  });

  test('renders the full shortcut overlay as an accessible dialog', () => {
    const previousFocus = document.createElement('button');
    previousFocus.textContent = 'Before';
    document.body.appendChild(previousFocus);
    previousFocus.focus();

    act(() => {
      root.render(React.createElement(ShortcutsHelp, { bindings, onClose: () => root.render(React.createElement(React.Fragment)) }));
    });

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    expect(dialog?.getAttribute('aria-labelledby')).toBe('shortcuts-help-title');
    expect(container.querySelector('#shortcuts-help-title')?.textContent).toBe('Help & Shortcuts');
    expect(container.textContent).toContain('Jump to next finding by severity');
    expect(container.textContent).toContain('Show all projects');
    expect(container.textContent).toContain('Select first visible project');
    expect(document.activeElement).toBe(container.querySelector<HTMLButtonElement>('.shortcuts-close'));
  });

  function paletteChordKeys(): (string | null)[] {
    const navGroup = Array.from(container.querySelectorAll<HTMLDivElement>('.shortcuts-group'))
      .find((group) => group.querySelector('h4')?.textContent === 'Navigation');
    expect(navGroup).toBeTruthy();
    const paletteRow = Array.from(navGroup!.querySelectorAll<HTMLDivElement>('.shortcut-row'))
      .find((row) => row.textContent?.includes('command palette'));
    expect(paletteRow).toBeTruthy();
    return Array.from(paletteRow!.querySelectorAll('.shortcut-keys kbd')).map((kbd) => kbd.textContent);
  }

  test('lists the command palette with its platform-aware chord under Navigation', () => {
    const originalPlatform = navigator.platform;
    try {
      // Off macOS the helper resolves the chord to Ctrl+K...
      Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Linux x86_64' });
      act(() => {
        root.render(React.createElement(ShortcutsHelp, { bindings, onClose: () => root.render(React.createElement(React.Fragment)) }));
      });
      expect(paletteChordKeys()).toEqual([...commandPaletteHintKeys('default')]);

      // ...and on macOS to the ⌘K glyph, proving the platform helper reaches the render path.
      Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
      act(() => {
        root.render(React.createElement(ShortcutsHelp, { bindings, onClose: () => root.render(React.createElement(React.Fragment)) }));
      });
      expect(paletteChordKeys()).toEqual([...commandPaletteHintKeys('mac')]);
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
    }
  });

  test('closes with question mark and traps Tab within the dialog', () => {
    let open = true;
    function render() {
      root.render(open ? React.createElement(ShortcutsHelp, { bindings, onClose: () => {
        open = false;
        render();
      } }) : React.createElement(React.Fragment));
    }

    act(render);
    const close = container.querySelector<HTMLButtonElement>('.shortcuts-close')!;
    // Shift+Tab from the first focusable wraps to the last one in the dialog,
    // which is the Getting Started CTA once the demo/guide links are present.
    const lastCta = container.querySelector<HTMLAnchorElement>('[data-testid="shortcuts-getting-started-link"]')!;
    close.focus();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Tab',
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }));
    });
    expect(document.activeElement).toBe(lastCta);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', {
        key: '?',
        bubbles: true,
        cancelable: true,
      }));
    });
    expect(container.querySelector('.shortcuts-help')).toBeNull();
  });

  test('opens the onboarding tour from the overlay CTA', () => {
    act(() => {
      root.render(React.createElement(ShortcutsHelp, { bindings, onClose: () => root.render(React.createElement(React.Fragment)) }));
    });

    act(() => {
      container.querySelector<HTMLButtonElement>('.shortcuts-tour-cta')?.click();
    });

    expect(getSnapshot()).toBe(true);
  });

  test('opens the read-only share view from the overlay CTA when wired', () => {
    let shareCount = 0;
    act(() => {
      root.render(React.createElement(ShortcutsHelp, {
        bindings,
        onClose: () => root.render(React.createElement(React.Fragment)),
        onShareView: () => { shareCount += 1; },
      }));
    });

    const shareCta = Array.from(container.querySelectorAll<HTMLButtonElement>('.shortcuts-tour-cta'))
      .find((btn) => btn.textContent?.includes('Share read-only view'));
    expect(shareCta).toBeTruthy();

    // The demo/Getting Started links are always available: they stay present
    // even in the share-enabled render, not only in the no-onShareView path.
    expect(container.querySelector('[data-testid="shortcuts-demo-link"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="shortcuts-getting-started-link"]')).toBeTruthy();

    act(() => {
      shareCta?.click();
    });

    expect(shareCount).toBe(1);
    // The tour CTA must not share the share handler.
    expect(getSnapshot()).toBe(false);
  });

  test('hides the share CTA when onShareView is not supplied', () => {
    act(() => {
      root.render(React.createElement(ShortcutsHelp, { bindings, onClose: () => root.render(React.createElement(React.Fragment)) }));
    });

    const shareCta = Array.from(container.querySelectorAll<HTMLButtonElement>('.shortcuts-tour-cta'))
      .find((btn) => btn.textContent?.includes('Share read-only view'));
    expect(shareCta).toBeUndefined();
    // The overlay stays usable — the tour CTA still renders.
    expect(container.querySelector('.shortcuts-tour-cta')).not.toBeNull();
  });

  test('always surfaces the demo and Getting Started links pointing at the shared constants', () => {
    act(() => {
      root.render(React.createElement(ShortcutsHelp, { bindings, onClose: () => root.render(React.createElement(React.Fragment)) }));
    });

    const demoLink = container.querySelector<HTMLAnchorElement>('[data-testid="shortcuts-demo-link"]');
    expect(demoLink).toBeTruthy();
    expect(demoLink?.textContent).toContain('Watch the 2-minute demo');
    expect(demoLink?.getAttribute('href')).toBe(NARRATED_DEMO_YOUTUBE_URL);
    expect(demoLink?.getAttribute('target')).toBe('_blank');
    expect(demoLink?.getAttribute('rel')).toBe('noopener noreferrer');

    const guideLink = container.querySelector<HTMLAnchorElement>('[data-testid="shortcuts-getting-started-link"]');
    expect(guideLink).toBeTruthy();
    expect(guideLink?.textContent).toContain('Getting Started');
    expect(guideLink?.getAttribute('href')).toBe(GETTING_STARTED_GUIDE_URL);
    expect(guideLink?.getAttribute('target')).toBe('_blank');
    expect(guideLink?.getAttribute('rel')).toBe('noopener noreferrer');

    // Both external links carry the screen-reader new-tab cue used elsewhere.
    expect(demoLink?.querySelector('.sr-only')?.textContent).toContain('opens in a new tab');
    expect(guideLink?.querySelector('.sr-only')?.textContent).toContain('opens in a new tab');
  });

  test('renders active custom bindings from the resolved shortcut map', () => {
    act(() => {
      root.render(React.createElement(ShortcutsHelp, {
        bindings: resolveShortcutBindings('mac', {
          mac: { next_bottleneck: 'Cmd+Ctrl+Space' },
        }),
        onClose: () => root.render(React.createElement(React.Fragment)),
      }));
    });

    expect(container.textContent).toContain('Jump to next finding by severity');
    expect(container.textContent).toContain('Cmd');
    expect(container.textContent).toContain('Ctrl');
    expect(container.textContent).toContain('Space');
    expect(container.textContent).not.toContain('Alt+N');
  });

  test('renders canonical CHORD_CONFLICT_MAP with all 8 g chords, stop/kill chord, and combobox suppression rule', () => {
    act(() => {
      root.render(React.createElement(ShortcutsHelp, {
        bindings,
        onClose: () => root.render(React.createElement(React.Fragment)),
      }));
    });

    const conflictMap = container.querySelector('[data-testid="shortcuts-chord-conflict-map"]');
    expect(conflictMap).toBeTruthy();
    const text = conflictMap?.textContent ?? '';
    for (const chord of ['Ctrl+K', 'Alt+L', 'g h', 'g t', 'g r', 'g v', 'g s', 'g i', 'g d', 'g n', 'Ctrl+Shift+Backspace', 'Esc']) {
      expect(text).toContain(chord);
    }
    expect(text).toContain('[role="combobox"]');
    expect(container.querySelector('[data-testid="shortcuts-conflict-scope-inbox"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="shortcuts-conflict-scope-finished"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="shortcuts-conflict-scope-unverified"]')).toBeTruthy();
  });

  test('renders monochrome SVG CTA icons without ASCII arrows and makes body focusable', () => {
    act(() => {
      root.render(React.createElement(ShortcutsHelp, {
        bindings,
        onClose: () => root.render(React.createElement(React.Fragment)),
        onShareView: () => {},
      }));
    });

    const body = container.querySelector<HTMLElement>('.shortcuts-body');
    expect(body?.getAttribute('tabindex')).toBe('0');
    expect(body?.getAttribute('role')).toBe('region');
    expect(body?.getAttribute('aria-label')).toBe('Keyboard shortcuts reference');

    const ctas = Array.from(container.querySelectorAll<HTMLElement>('.shortcuts-tour-cta'));
    expect(ctas).toHaveLength(4);
    for (const cta of ctas) {
      expect(cta.textContent).not.toContain('->');
      const svg = cta.querySelector('svg[aria-hidden="true"]');
      expect(svg).not.toBeNull();
    }
  });

  test('drives Navigation chords (g-leader) and Global chords live from canonical definitions', () => {
    act(() => {
      root.render(React.createElement(ShortcutsHelp, {
        bindings,
        onClose: () => root.render(React.createElement(React.Fragment)),
      }));
    });

    const gNavSection = container.querySelector('[data-testid="shortcuts-g-nav-chords"]');
    expect(gNavSection?.querySelector('h4')?.textContent).toBe('Navigation chords (g-leader)');
    for (const entry of G_NAV_CHORDS) {
      expect(gNavSection?.textContent).toContain(entry.chord);
      expect(gNavSection?.textContent).toContain(entry.label);
    }

    const globalSection = container.querySelector('[data-testid="shortcuts-global-chords"]');
    expect(globalSection?.querySelector('h4')?.textContent).toBe('Global chords');
    for (const entry of GLOBAL_CHORDS) {
      expect(globalSection?.textContent).toContain(entry.chord);
      expect(globalSection?.textContent).toContain(entry.label);
    }
    const globalCopies = Array.from(globalSection!.querySelectorAll('.shortcuts-global-copy'));
    expect(globalCopies).toHaveLength(GLOBAL_CHORDS.length);
    for (const copy of globalCopies) {
      const sep = copy.querySelector('.shortcuts-global-sep');
      expect(sep).not.toBeNull();
      expect(sep?.getAttribute('aria-hidden')).toBe('true');
      expect(sep?.textContent).toBe('—');
    }
  });
});
