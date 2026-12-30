import React from 'react';
import { getGNavChordForTarget, type NavChordTarget } from '../design-system/keyboard-chords.js';

/** Top-level shell routes for the Kookr workspace (I-04, I-05, I-07). */
export type AppRoute = 'inbox' | 'tasks' | 'schedules' | 'insights' | 'system' | 'finished' | 'verify' | 'prs';

export interface PrimaryRailRouteDef {
  route: Exclude<AppRoute, 'finished' | 'verify' | 'prs'>;
  label: string;
  href: string;
  chordTarget: NavChordTarget;
  chord: string;
}

/** The 5 persistent routes rendered in the slim 56px primary rail. */
export const PRIMARY_RAIL_ROUTES: readonly PrimaryRailRouteDef[] = [
  { route: 'inbox', label: 'Inbox', href: '/', chordTarget: 'inbox', chord: getGNavChordForTarget('inbox')?.chord ?? 'g h' },
  { route: 'tasks', label: 'Tasks', href: '/tasks', chordTarget: 'tasks', chord: getGNavChordForTarget('tasks')?.chord ?? 'g t' },
  { route: 'schedules', label: 'Schedules', href: '/schedules', chordTarget: 'schedules', chord: getGNavChordForTarget('schedules')?.chord ?? 'g s' },
  { route: 'insights', label: 'Insights', href: '/insights', chordTarget: 'insights', chord: getGNavChordForTarget('insights')?.chord ?? 'g i' },
  { route: 'system', label: 'System', href: '/system', chordTarget: 'system', chord: getGNavChordForTarget('system')?.chord ?? 'g d' },
] as const;

export interface PrimaryRailProps {
  activeRoute: AppRoute;
  onSelectRoute: (route: AppRoute) => void;
  onOpenSettings: () => void;
  /** Unified total badge count on Inbox (reconciled with `UnifiedInboxView` `totalCount`). */
  inboxCount?: number;
  /** Optional reconciliation breakdown (`blockingCount` / `opinionsWantedCount` / `infoCount`) for accessible labels. */
  inboxBreakdown?: {
    blockingCount: number;
    opinionsWantedCount: number;
    infoCount?: number;
    totalCount?: number;
  };
  /** Teal badge count on Tasks (active/working agents). */
  tasksCount?: number;
  /** Forces mobile bottom tab bar layout (also triggered automatically below 768px). */
  compact?: boolean;
  className?: string;
}

function RailIcon({ route }: { route: PrimaryRailRouteDef['route'] | 'settings' }): React.ReactElement {
  switch (route) {
    case 'inbox':
      return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
          <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
        </svg>
      );
    case 'tasks':
      return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polygon points="12 2 2 7 12 12 22 7 12 2" />
          <polyline points="2 17 12 22 22 17" />
          <polyline points="2 12 12 17 22 12" />
        </svg>
      );
    case 'schedules':
      return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <polyline points="12 7 12 12 15.5 14" />
        </svg>
      );
    case 'insights':
      return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <line x1="6" y1="20" x2="6" y2="14" />
          <line x1="12" y1="20" x2="12" y2="6" />
          <line x1="18" y1="20" x2="18" y2="10" />
        </svg>
      );
    case 'system':
      return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="3 12 7 12 10 5 14 19 17 12 21 12" />
        </svg>
      );
    case 'settings':
      return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c0 .66.39 1.26 1 1.51H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
      );
  }
}

function formatBadgeCount(count: number): string {
  return count > 99 ? '99+' : String(count);
}

/**
 * Slim 56px left navigation rail (desktop) that morphs into a safe-area-aware
 * bottom tab bar below 768px. Exposes the 5 persistent routes plus Settings.
 */
export function PrimaryRail({
  activeRoute,
  onSelectRoute,
  onOpenSettings,
  inboxCount = 0,
  inboxBreakdown,
  tasksCount = 0,
  compact = false,
  className = '',
}: PrimaryRailProps): React.ReactElement {
  return (
    <nav
      aria-label="Primary navigation"
      data-testid="primary-rail"
      data-compact={compact ? 'true' : undefined}
      className={`primary-rail${compact ? ' primary-rail--compact' : ''}${className ? ` ${className}` : ''}`}
    >
      <div className="primary-rail__routes">
        {PRIMARY_RAIL_ROUTES.map((item) => {
          const isActive = item.route === 'tasks'
            ? activeRoute === 'tasks' || activeRoute === 'finished' || activeRoute === 'verify' || activeRoute === 'prs'
            : activeRoute === item.route;
          const resolvedInboxCount = inboxBreakdown?.totalCount ?? inboxCount;
          const badgeCount = item.route === 'inbox'
            ? resolvedInboxCount
            : item.route === 'tasks'
              ? tasksCount
              : 0;
          const badgeTone = item.route === 'inbox' ? 'amber' : 'teal';
          const infoLabel = inboxBreakdown?.infoCount && inboxBreakdown.infoCount > 0
            ? `, ${inboxBreakdown.infoCount} info`
            : '';
          const countLabel = item.route === 'inbox' && inboxBreakdown && badgeCount > 0
            ? `, ${badgeCount} (${inboxBreakdown.blockingCount} blocking, ${inboxBreakdown.opinionsWantedCount} ${inboxBreakdown.opinionsWantedCount === 1 ? 'opinion' : 'opinions'} wanted${infoLabel})`
            : badgeCount > 0
              ? `, ${badgeCount}`
              : '';
          const ariaLabel = `${item.label}${countLabel} (${item.chord})`;

          return (
            <button
              key={item.route}
              type="button"
              className={`primary-rail__btn${isActive ? ' primary-rail__btn--active' : ''}`}
              aria-label={ariaLabel}
              aria-current={isActive ? 'page' : undefined}
              title={`${item.label} (${item.chord})`}
              data-testid={`rail-route-${item.route}`}
              data-route-href={item.href}
              onClick={() => onSelectRoute(item.route)}
            >
              <RailIcon route={item.route} />
              {badgeCount > 0 && (
                <span
                  className={`primary-rail__badge primary-rail__badge--${badgeTone}`}
                  data-testid={`rail-badge-${item.route}`}
                  aria-hidden="true"
                >
                  {formatBadgeCount(badgeCount)}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <div className="primary-rail__bottom">
        <button
          type="button"
          className="primary-rail__btn"
          aria-label="Settings"
          title="Settings"
          data-testid="rail-settings-btn"
          onClick={onOpenSettings}
        >
          <RailIcon route="settings" />
        </button>
      </div>
    </nav>
  );
}
