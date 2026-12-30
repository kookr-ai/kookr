import React, { useEffect, useState, useMemo, useCallback, useId, useRef } from 'react';
import { useKookrStore } from '../store/useStore.js';
import { useEscapeToClose } from '../hooks/useEscapeToClose.js';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { ACHIEVEMENT_CATALOG } from '../../shared/contracts/achievement-catalog.js';
import type { AchievementDefinition } from '../../shared/contracts/achievement-catalog.js';
import type { ClientMessage } from '../../shared/protocol.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import {
  detectShortcutPlatform,
  getDefaultShortcutBindings,
  matchesShortcutAction,
  type ShortcutBindingMap,
} from '../../shared/contracts/shortcut-bindings.js';
import { ShortcutKeys } from './ShortcutKeys.js';
import '../styles/features-r3-oss-achievements.css';

interface Props {
  onClose: () => void;
  send: (msg: ClientMessage) => void;
  shortcutBindings?: ShortcutBindingMap;
}

const CATEGORY_LABELS: Record<AchievementDefinition['category'], string> = {
  'first-steps': 'First Steps',
  'feature-discovery': 'Field Guide',
  'multi-agent': 'Battle Honors',
  'easter-egg': 'Folklore',
};

const CATEGORY_ORDER: AchievementDefinition['category'][] = [
  'first-steps',
  'feature-discovery',
  'multi-agent',
  'easter-egg',
];

function formatDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function defaultShortcutBindings(): ShortcutBindingMap {
  return getDefaultShortcutBindings(detectShortcutPlatform());
}

function CategoryIcon({ category }: { category: AchievementDefinition['category'] }) {
  switch (category) {
    case 'first-steps':
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76" />
        </svg>
      );
    case 'feature-discovery':
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
        </svg>
      );
    case 'multi-agent':
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="8" r="6" />
          <path d="M15.477 12.89 17 22l-5-3-5 3 1.523-9.11" />
        </svg>
      );
    case 'easter-egg':
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z" />
          <path d="M5 3v4" />
          <path d="M3 5h4" />
        </svg>
      );
  }
}

function StreakIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z" />
    </svg>
  );
}

function CheckCircleIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

function LockIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4" y="11" width="16" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </svg>
  );
}

export function AchievementsPanel({ onClose, send, shortcutBindings = defaultShortcutBindings() }: Props) {
  const achievements = useKookrStore((s) => s.achievements);
  const counters = useKookrStore((s) => s.achievementCounters);
  const streak = useKookrStore((s) => s.achievementStreak);
  const achievementsEnabled = useKookrStore((s) => s.achievementsEnabled);
  const setAchievementsEnabled = useKookrStore((s) => s.setAchievementsEnabled);
  const [showResetConfirm, setShowResetConfirm] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);

  // Group catalog by category
  const grouped = useMemo(() => {
    const groups = new Map<AchievementDefinition['category'], AchievementDefinition[]>();
    for (const cat of CATEGORY_ORDER) groups.set(cat, []);
    for (const a of ACHIEVEMENT_CATALOG) {
      groups.get(a.category)!.push(a);
    }
    return groups;
  }, []);

  const unlockedCount = Object.keys(achievements).length;
  const totalCount = ACHIEVEMENT_CATALOG.length;

  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useEscapeToClose(onClose);
  useDialogFocus({ dialogRef });

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (matchesShortcutAction(e, shortcutBindings, 'toggle_achievements')) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    }
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [onClose, shortcutBindings]);

  // The reset reply arrives as a window event (see useWebSocket). `stopWaiting`
  // removes the listener and the timer of the reset in flight, if there is one.
  const stopWaitingRef = useRef<(() => void) | null>(null);
  useEffect(() => () => stopWaitingRef.current?.(), []);

  const closeResetConfirm = useCallback(() => {
    stopWaitingRef.current?.();
    setResetting(false);
    setResetError(null);
    setShowResetConfirm(false);
  }, []);

  const handleReset = useCallback(() => {
    // One request at a time: a second click or Enter must not send it again.
    if (stopWaitingRef.current) return;
    setResetting(true);
    setResetError(null);

    function stopWaiting() {
      clearTimeout(timeout);
      window.removeEventListener('achievement-reset-ack', onAck);
      stopWaitingRef.current = null;
    }
    // A refused or unanswered reset keeps the dialog open and says so, instead
    // of closing as if the progress had been cleared.
    function fail(message: string) {
      stopWaiting();
      setResetting(false);
      setResetError(message);
    }
    function onAck(e: Event) {
      const detail = (e as CustomEvent<{ success?: boolean; error?: string }>).detail;
      if (!detail?.success) {
        fail(detail?.error ? `Reset failed: ${detail.error}` : 'Reset failed.');
        return;
      }
      stopWaiting();
      useKookrStore.setState({ achievements: {} });
      setResetting(false);
      setShowResetConfirm(false);
    }
    const timeout = setTimeout(() => {
      fail('No reply from Kookr. The reset may not have happened; try again.');
    }, 5000);
    window.addEventListener('achievement-reset-ack', onAck);
    stopWaitingRef.current = stopWaiting;

    send({ type: 'achievement:reset' });
  }, [send]);

  const handleToggleEnabled = useCallback(() => {
    const next = !achievementsEnabled;
    setAchievementsEnabled(next);
    send({ type: 'achievement:setEnabled', enabled: next });
  }, [achievementsEnabled, setAchievementsEnabled, send]);

  if (showResetConfirm) {
    return (
      <ConfirmDialog
        title="Reset Achievements"
        message="Reset all achievement progress? This cannot be undone."
        confirmLabel={resetting ? 'Resetting...' : 'Reset'}
        confirmClass="btn-danger"
        confirmDisabled={resetting}
        onConfirm={handleReset}
        onClose={closeResetConfirm}
      >
        {resetError ? <div role="alert" className="settings-error">{resetError}</div> : null}
      </ConfirmDialog>
    );
  }

  return (
    <div className="dialog-overlay" onClick={onClose}>
      <div
        className="achievements-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="achievements-header">
          <div>
            <h3 id={titleId}>Achievements</h3>
            <span className="achievements-progress">
              {unlockedCount} of {totalCount} unlocked
            </span>
          </div>
          <button type="button" className="achievements-close" onClick={onClose} aria-label="Close">
            &times;
          </button>
        </div>

        {!achievementsEnabled && (
          <div className="achievements-disabled-message">
            Achievements are disabled. Enable to start tracking.
          </div>
        )}

        <div
          className="achievements-body"
          tabIndex={0}
          role="region"
          aria-label="Achievements list"
        >
          {CATEGORY_ORDER.map((cat) => {
            const items = grouped.get(cat)!;
            if (items.length === 0) return null;
            return (
              <div key={cat} className="achievements-category">
                <h4>{CATEGORY_LABELS[cat]}</h4>
                <div className="achievements-grid">
                  {items.map((a) => {
                    const unlocked = a.id in achievements;
                    const isEasterEgg = a.category === 'easter-egg';
                    return (
                      <div key={a.id} className={`achievement-item ${unlocked ? 'unlocked' : 'locked'}`}>
                        <span className="achievement-emoji achievement-icon">
                          <CategoryIcon category={a.category} />
                        </span>
                        <div className="achievement-info">
                          <span className="achievement-name">
                            {a.name}
                            {a.id === 'iron-streak' && streak.currentStreak > 0 && !unlocked && (
                              <span className="achievement-streak">
                                <StreakIcon />
                                <span>{streak.currentStreak} day{streak.currentStreak === 1 ? '' : 's'}</span>
                              </span>
                            )}
                          </span>
                          <span className="achievement-desc">
                            {unlocked || !isEasterEgg ? a.description : 'A surprise awaits...'}
                          </span>
                          {!unlocked && a.tier && (
                            <span className="achievement-tier-progress">
                              {Math.min(counters[a.tier.counterKey] ?? 0, a.tier.target)} / {a.tier.target}
                              <span className="achievement-tier-bar">
                                <span
                                  className="achievement-tier-bar-fill"
                                  style={{ width: `${Math.min(100, ((counters[a.tier.counterKey] ?? 0) / a.tier.target) * 100)}%` }}
                                />
                              </span>
                            </span>
                          )}
                          {unlocked ? (
                            <span className="achievement-meta earned">
                              Earned {formatDate(achievements[a.id])}
                            </span>
                          ) : (
                            a.hint && (
                              <span className="achievement-meta hint">
                                Hint: {a.hint}
                              </span>
                            )
                          )}
                        </div>
                        <span className="achievement-status">
                          {unlocked ? <CheckCircleIcon /> : <LockIcon />}
                          <span className="sr-only">{unlocked ? 'Unlocked' : 'Locked'}</span>
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>

        <div className="achievements-footer">
          <button
            className={`btn-toggle ${achievementsEnabled ? 'on' : 'off'}`}
            onClick={handleToggleEnabled}
          >
            Achievements: {achievementsEnabled ? 'ON' : 'OFF'}
          </button>
          <button
            className="btn-secondary"
            onClick={() => setShowResetConfirm(true)}
          >
            Reset Progress
          </button>
        </div>

        <div className="achievements-hint">
          Press <ShortcutKeys binding={shortcutBindings.toggle_achievements} /> or <kbd>Esc</kbd> to close
        </div>
      </div>
    </div>
  );
}
