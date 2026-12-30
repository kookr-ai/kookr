import React, { useEffect, useRef } from 'react';
import { useEscapeToClose } from '../hooks/useEscapeToClose.js';
import { open as openOnboardingTour } from '../store/onboarding-store.js';
import { NARRATED_DEMO_YOUTUBE_URL } from './OnboardingTour.js';
import { GETTING_STARTED_GUIDE_URL } from './OverviewEmptyState.js';
import {
  commandPaletteHintKeys,
  detectShortcutPlatform,
  getShortcutHelpGroups,
  matchesShortcutAction,
  type ShortcutBindingMap,
} from '../../shared/contracts/shortcut-bindings.js';
import {
  CHORD_CONFLICT_MAP,
  EDITABLE_SUPPRESSION_RULE,
  G_NAV_CHORDS,
  GLOBAL_CHORDS,
  type ChordConflictScope,
} from '../design-system/keyboard-chords.js';
import { ShortcutKeys } from './ShortcutKeys.js';
import '../styles/features-r3-shortcuts.css';

const CONFLICT_SCOPES: readonly ChordConflictScope[] = ['Global', 'Inbox', 'Finished', 'Unverified'];

interface Props {
  bindings: ShortcutBindingMap;
  onClose: () => void;
  /** Opens the read-only Share view. When omitted, the Share CTA is hidden. */
  onShareView?: () => void;
}

const CONTEXTUAL_SHORTCUTS = [
  {
    title: 'Responding to findings',
    shortcuts: [
      { keys: ['Enter'], description: 'Send response; when empty, advance to next item' },
      { keys: ['1'], description: 'Trigger quick action by number', context: 'when response input is empty' },
    ],
  },
  {
    title: 'Dialogs',
    shortcuts: [
      { keys: ['Esc'], description: 'Close current dialog or cancel editing' },
      { keys: ['Enter'], description: 'Confirm / submit in dialogs and inline edits' },
    ],
  },
];

export function ShortcutsHelp({ bindings, onClose, onShareView }: Props) {
  useEscapeToClose(onClose);
  const shortcutGroups = getShortcutHelpGroups(bindings);
  // The command palette chord is not in SHORTCUT_ACTIONS (App hardcodes the
  // keydown), so surface it here via the platform-aware helper rather than the
  // binding map — ⌘K on macOS, Ctrl+K elsewhere.
  const navigationShortcuts = [
    {
      keys: commandPaletteHintKeys(detectShortcutPlatform()),
      description: 'Open the command palette to jump to a command, task, finding, or project',
    },
  ];
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (matchesShortcutAction(e, bindings, 'toggle_shortcuts_help')) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }

      if (e.key === 'Tab') {
        keepFocusInDialog(e, dialogRef.current);
      }
    }
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [bindings, onClose]);

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButtonRef.current?.focus();

    return () => {
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, []);

  function handleReplayTour() {
    openOnboardingTour();
    onClose();
  }

  return (
    <div className="dialog-overlay" onClick={onClose}>
      <div
        ref={dialogRef}
        className="shortcuts-help"
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcuts-help-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="shortcuts-header">
          <h3 id="shortcuts-help-title">Help &amp; Shortcuts</h3>
          <button ref={closeButtonRef} className="shortcuts-close" onClick={onClose} aria-label="Close">
            &times;
          </button>
        </div>
        <div
          className="shortcuts-body"
          tabIndex={0}
          role="region"
          aria-label="Keyboard shortcuts reference"
        >
          <div className="shortcuts-group shortcuts-cta-row">
            <button
              type="button"
              className="shortcuts-tour-cta"
              onClick={handleReplayTour}
            >
              Take the product tour
              <CtaArrowIcon />
            </button>
            <a
              className="shortcuts-tour-cta"
              href={NARRATED_DEMO_YOUTUBE_URL}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="shortcuts-demo-link"
            >
              Watch the 2-minute demo
              <span className="sr-only"> (opens in a new tab)</span>
              <CtaArrowIcon external />
            </a>
            <a
              className="shortcuts-tour-cta"
              href={GETTING_STARTED_GUIDE_URL}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="shortcuts-getting-started-link"
            >
              Getting Started
              <span className="sr-only"> (opens in a new tab)</span>
              <CtaArrowIcon external />
            </a>
            {onShareView && (
              <button
                type="button"
                className="shortcuts-tour-cta"
                onClick={onShareView}
              >
                Share read-only view
                <CtaArrowIcon />
              </button>
            )}
          </div>
          {shortcutGroups.map((group) => (
            <div key={group.title} className="shortcuts-group">
              <h4>{group.title}</h4>
              <div className="shortcuts-list">
                {group.shortcuts.map((shortcut) => (
                  <div key={shortcut.id} className="shortcut-row">
                    <span className="shortcut-keys">
                      <ShortcutKeys binding={shortcut.binding} plusClassName="shortcut-plus" />
                    </span>
                    <span className="shortcut-desc">
                      {shortcut.description}
                      {shortcut.context && (
                        <span className="shortcut-context"> ({shortcut.context})</span>
                      )}
                    </span>
                  </div>
                ))}
                {group.title === 'Navigation' &&
                  navigationShortcuts.map((shortcut) => (
                    <div key={shortcut.keys.join('+')} className="shortcut-row">
                      <span className="shortcut-keys">
                        <ShortcutKeys keys={shortcut.keys} plusClassName="shortcut-plus" />
                      </span>
                      <span className="shortcut-desc">{shortcut.description}</span>
                    </div>
                  ))}
              </div>
            </div>
          ))}
          {CONTEXTUAL_SHORTCUTS.map((group) => (
            <div key={`contextual-${group.title}`} className="shortcuts-group">
              <h4>{group.title}</h4>
              <div className="shortcuts-list">
                {group.shortcuts.map((shortcut) => (
                  <div key={shortcut.keys.join('+')} className="shortcut-row">
                    <span className="shortcut-keys">
                      <ShortcutKeys keys={shortcut.keys} plusClassName="shortcut-plus" />
                    </span>
                    <span className="shortcut-desc">
                      {shortcut.description}
                      {shortcut.context && (
                        <span className="shortcut-context"> ({shortcut.context})</span>
                      )}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ))}
          <div className="shortcuts-group" data-testid="shortcuts-g-nav-chords">
            <h4>Navigation chords (g-leader)</h4>
            <div className="shortcuts-g-nav-grid">
              {G_NAV_CHORDS.map((entry) => (
                <div key={entry.target} className="shortcuts-g-nav-item">
                  <kbd className="shortcuts-chord-kbd">{entry.chord}</kbd>
                  <span className="shortcuts-g-nav-label">{entry.label}</span>
                </div>
              ))}
            </div>
          </div>
          <div className="shortcuts-group" data-testid="shortcuts-global-chords">
            <h4>Global chords</h4>
            <div className="shortcuts-global-list">
              {GLOBAL_CHORDS.map((entry) => (
                <div key={entry.id} className="shortcuts-global-row">
                  <kbd className="shortcuts-chord-kbd">{entry.chord}</kbd>
                  <span className="shortcuts-global-copy">
                    <span className="shortcuts-global-label">{entry.label}</span>
                    <span className="shortcuts-global-sep" aria-hidden="true">&mdash;</span>
                    <span className="shortcuts-global-desc">{entry.description}</span>
                  </span>
                </div>
              ))}
            </div>
          </div>
          <div className="shortcuts-group" data-testid="shortcuts-chord-conflict-map">
            <h4>Chord &amp; conflict map</h4>
            <p className="shortcuts-conflict-note">{EDITABLE_SUPPRESSION_RULE}.</p>
            <div className="shortcuts-conflict-grid">
              {CONFLICT_SCOPES.map((scope) => {
                const entries = CHORD_CONFLICT_MAP.filter((entry) => entry.scope === scope);
                return (
                  <div key={scope} className="shortcuts-conflict-scope" data-testid={`shortcuts-conflict-scope-${scope.toLowerCase()}`}>
                    <h5>{scope}</h5>
                    <div className="shortcuts-list">
                      {entries.map((entry) => (
                        <div key={entry.id} className="shortcut-row shortcuts-conflict-row">
                          <span className="shortcut-keys">
                            <kbd>{entry.chord}</kbd>
                          </span>
                          <span className="shortcut-desc">
                            {entry.action}
                            <span className="shortcut-context"> — {entry.suppressedIn}</span>
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
        <div className="shortcuts-footer">
          Press <kbd>?</kbd> or <kbd>Esc</kbd> to close
        </div>
      </div>
    </div>
  );
}

function CtaArrowIcon({ external = false }: { external?: boolean }) {
  return (
    <svg
      className="shortcuts-cta-icon"
      viewBox="0 0 16 16"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {external ? (
        <>
          <path d="M5.5 10.5l5-5" />
          <path d="M6.5 5.5h4v4" />
        </>
      ) : (
        <path d="M6 3.5L10.5 8 6 12.5" />
      )}
    </svg>
  );
}

function keepFocusInDialog(event: KeyboardEvent, dialog: HTMLElement | null): void {
  if (!dialog) return;
  const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(
    'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
  )).filter((element) => !element.hasAttribute('disabled') && !element.getAttribute('aria-hidden'));

  if (focusable.length === 0) return;

  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement;

  if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}
