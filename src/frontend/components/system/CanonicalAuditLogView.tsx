import React, { useEffect, useMemo, useState } from 'react';
import type {
  GuardedEvent,
  GuardedEventSource,
  GuardedEventState,
} from '../../../shared/contracts/guarded-event.js';
import { useGuardedEventsStore } from '../../store/guarded-events-store.js';
import { Badge, Button, Icon, type BadgeProps } from '../ui/index.js';

export type AuditLogSourceFilter = GuardedEventSource | 'quarantine' | 'all';
export type AuditLogStoreStatus = 'ready' | 'loading' | 'unavailable' | 'error';
export type AuditSortColumn = 'time' | 'source' | 'actor' | 'summary' | 'idempotencyKey' | 'state';
export type AuditSortDirection = 'ascending' | 'descending';

const SOURCE_OPTIONS: readonly AuditLogSourceFilter[] = [
  'all',
  'policy',
  'breaker',
  'lucy',
  'pr',
  'quarantine',
];

const SOURCE_PILL_LABELS: Record<AuditLogSourceFilter, string> = {
  all: 'All',
  policy: 'Policy',
  breaker: 'Breakers',
  lucy: 'Lucy',
  pr: 'PRs',
  quarantine: 'Quarantine',
};

function isQuarantineEvent(entry: GuardedEvent): boolean {
  return (
    entry.idempotencyKey.startsWith('detector:')
    || typeof entry.details?.detectorType === 'string'
  );
}

const COLUMNS: readonly { key: AuditSortColumn; label: string }[] = [
  { key: 'time', label: 'TIME' },
  { key: 'source', label: 'SOURCE' },
  { key: 'actor', label: 'ACTOR' },
  { key: 'summary', label: 'EVENT / REASON' },
  { key: 'idempotencyKey', label: 'IDEMPOTENCY KEY' },
  { key: 'state', label: 'STATE' },
];

function readInitialFiltersFromUrl(): { source: AuditLogSourceFilter; auditRef: string } {
  if (typeof window === 'undefined') return { source: 'all', auditRef: '' };
  const params = new URLSearchParams(window.location.search);
  const rawSource = params.get('source') ?? 'all';
  const source: AuditLogSourceFilter = SOURCE_OPTIONS.includes(rawSource as AuditLogSourceFilter)
    ? (rawSource as AuditLogSourceFilter)
    : 'all';
  const auditRef = params.get('audit') ?? params.get('auditRef') ?? '';
  return { source, auditRef };
}

function writeFiltersToUrl(source: AuditLogSourceFilter, auditRef: string): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  const url = new URL(window.location.href);
  if (source === 'all') {
    url.searchParams.delete('source');
  } else {
    url.searchParams.set('source', source);
  }
  const trimmed = auditRef.trim();
  if (trimmed.length === 0) {
    url.searchParams.delete('audit');
  } else {
    url.searchParams.set('audit', trimmed);
  }
  url.searchParams.delete('auditRef');
  const next = `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState(window.history.state, '', next);
}

function stateBadgeProps(state: GuardedEventState): Pick<BadgeProps, 'tone' | 'status'> {
  switch (state) {
    case 'committed':
      return { tone: 'ok' };
    case 'held':
      return { tone: 'degraded' };
    case 'pending':
      return { tone: 'info' };
    case 'failed':
      return { tone: 'critical' };
    case 'cancelled':
    default:
      return { status: 'neutral' };
  }
}

function formatEventTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function compareEvents(a: GuardedEvent, b: GuardedEvent, column: AuditSortColumn): number {
  switch (column) {
    case 'time': {
      const ta = Date.parse(a.createdAt);
      const tb = Date.parse(b.createdAt);
      const safeA = Number.isFinite(ta) ? ta : 0;
      const safeB = Number.isFinite(tb) ? tb : 0;
      return safeA - safeB || a.eventId.localeCompare(b.eventId);
    }
    case 'source':
      return a.source.localeCompare(b.source);
    case 'actor':
      return a.actor.localeCompare(b.actor);
    case 'summary':
      return a.summary.localeCompare(b.summary);
    case 'idempotencyKey':
      return a.idempotencyKey.localeCompare(b.idempotencyKey);
    case 'state':
      return a.state.localeCompare(b.state);
  }
}

export interface CanonicalAuditLogViewProps {
  /** Override initial `?source=` filter. */
  initialSource?: AuditLogSourceFilter;
  /** Override initial `auditRef` / key search filter. */
  initialAuditRef?: string;
  /** Optional cap on visible rows (used for compact preview cards). */
  limit?: number;
  /** Sync active filters into `?source=` and `?audit=` query params (default `true`). */
  syncUrl?: boolean;
  /** Optional action button to expand from a compact preview into the full Audit Log tab. */
  onOpenFullAuditLog?: () => void;
  /** Subtitle text override. */
  subtitle?: string;
  /** Explicit backing-store readiness status (defaults to `useGuardedEventsStore.hydrationStatus`, mapping `'idle'` to `'ready'`). */
  storeStatus?: AuditLogStoreStatus;
  /** Optional error detail when `storeStatus` is `'error'` or `'unavailable'` (defaults to `useGuardedEventsStore.hydrationError`). */
  storeError?: string | null;
  /** Optional retry callback for `'error'` or `'unavailable'` states. */
  onRetry?: () => void;
  className?: string;
}

/**
 * Canonical `System > Audit Log` table backed by `useGuardedEventsStore`
 * (Wave 3, I-06). Supports wrapping human source filter pills, `auditRef` /
 * idempotency-key search, URL query-param sync, explicit empty/error states,
 * and accessible column sorting via `aria-sort`.
 */
export function CanonicalAuditLogView({
  initialSource,
  initialAuditRef,
  limit,
  syncUrl = true,
  onOpenFullAuditLog,
  subtitle = 'single canonical timeline',
  storeStatus,
  storeError,
  onRetry,
  className,
}: CanonicalAuditLogViewProps): React.ReactElement {
  const events = useGuardedEventsStore((state) => state.events);
  const hydrationStatus = useGuardedEventsStore((state) => state.hydrationStatus);
  const hydrationError = useGuardedEventsStore((state) => state.hydrationError);
  const hydrateFromServer = useGuardedEventsStore((state) => state.hydrateFromServer);
  const resolvedStoreStatus: AuditLogStoreStatus = storeStatus
    ?? (hydrationStatus === 'idle' ? 'ready' : hydrationStatus);
  const resolvedStoreError = storeError !== undefined
    ? storeError
    : (resolvedStoreStatus === 'error' || resolvedStoreStatus === 'unavailable'
      ? hydrationError
      : null);
  const [urlDefaults] = useState(() => readInitialFiltersFromUrl());
  const [sourceFilter, setSourceFilter] = useState<AuditLogSourceFilter>(
    initialSource ?? urlDefaults.source,
  );
  const [auditQuery, setAuditQuery] = useState(initialAuditRef ?? urlDefaults.auditRef);
  const [sortColumn, setSortColumn] = useState<AuditSortColumn>('time');
  const [sortDirection, setSortDirection] = useState<AuditSortDirection>('descending');

  useEffect(() => {
    if (syncUrl) {
      writeFiltersToUrl(sourceFilter, auditQuery);
    }
  }, [syncUrl, sourceFilter, auditQuery]);

  const { visibleEvents, totalMatching } = useMemo(() => {
    const query = auditQuery.trim().toLowerCase();
    const matched = events.filter((entry) => {
      if (sourceFilter === 'quarantine') {
        if (!isQuarantineEvent(entry)) return false;
      } else if (sourceFilter !== 'all' && entry.source !== sourceFilter) {
        return false;
      }
      if (
        query
        && !entry.auditRef.toLowerCase().includes(query)
        && !entry.eventId.toLowerCase().includes(query)
        && !entry.idempotencyKey.toLowerCase().includes(query)
        && !entry.summary.toLowerCase().includes(query)
      ) {
        return false;
      }
      return true;
    });

    const sorted = [...matched].sort((a, b) => {
      const cmp = compareEvents(a, b, sortColumn);
      return sortDirection === 'ascending' ? cmp : -cmp;
    });

    const capped = limit !== undefined && limit > 0
      ? sorted.slice(0, limit)
      : sorted;

    return { visibleEvents: capped, totalMatching: matched.length };
  }, [events, sourceFilter, auditQuery, sortColumn, sortDirection, limit]);

  function handleRetry(): void {
    if (onRetry) {
      onRetry();
    } else {
      void hydrateFromServer();
    }
  }

  function handleClearFilters(): void {
    setSourceFilter('all');
    setAuditQuery('');
  }

  function handleSort(column: AuditSortColumn): void {
    if (sortColumn === column) {
      setSortDirection((prev) => (prev === 'ascending' ? 'descending' : 'ascending'));
    } else {
      setSortColumn(column);
      setSortDirection(column === 'time' ? 'descending' : 'ascending');
    }
  }

  const classes = ['canonical-audit', className].filter(Boolean).join(' ');
  const isStoreFailure = resolvedStoreStatus === 'unavailable' || resolvedStoreStatus === 'error';
  const hasActiveFilter = sourceFilter !== 'all' || auditQuery.trim().length > 0;

  return (
    <section className={classes} data-testid="canonical-audit-log" aria-label="Canonical audit log">
      <div className="canonical-audit__header">
        <div className="canonical-audit__title-group">
          <h3 className="canonical-audit__title">System &gt; Audit Log</h3>
          <span className="canonical-audit__subtitle">{subtitle}</span>
        </div>
        <div className="canonical-audit__controls">
          <div role="group" aria-label="Filter audit events by source" className="canonical-audit__filters">
            {SOURCE_OPTIONS.map((option) => {
              const active = sourceFilter === option;
              return (
                <button
                  key={option}
                  type="button"
                  className={`canonical-audit__pill${active ? ' canonical-audit__pill--active' : ''}`}
                  data-source-filter={option}
                  aria-pressed={active}
                  onClick={() => setSourceFilter(option)}
                >
                  {SOURCE_PILL_LABELS[option]}
                </button>
              );
            })}
          </div>
          <input
            type="search"
            className="canonical-audit__search"
            aria-label="Filter by audit reference"
            placeholder={'Filter auditRef or key\u2026'}
            value={auditQuery}
            onChange={(event) => setAuditQuery(event.target.value)}
          />
        </div>
      </div>

      {isStoreFailure ? (
        <div
          className="canonical-audit__empty canonical-audit__empty--error"
          data-testid="canonical-audit-empty-error"
          role="alert"
        >
          <span className="canonical-audit__empty-title">
            <Icon name="error" size={16} />
            <span>
              {resolvedStoreStatus === 'unavailable'
                ? 'Audit store unavailable'
                : 'Unable to load audit events'}
            </span>
          </span>
          <p className="canonical-audit__empty-copy">
            {resolvedStoreError
              || (resolvedStoreStatus === 'unavailable'
                ? 'The guarded-events audit store could not be reached. Local entries remain cached when available.'
                : 'An error occurred while reading the canonical audit timeline.')}
          </p>
          <Button variant="secondary" size="sm" onClick={handleRetry}>
            Retry
          </Button>
        </div>
      ) : resolvedStoreStatus === 'loading' && visibleEvents.length === 0 ? (
        <div
          className="canonical-audit__empty"
          data-testid="canonical-audit-empty-loading"
          role="status"
        >
          <span className="canonical-audit__empty-title">Loading audit events&hellip;</span>
        </div>
      ) : events.length === 0 ? (
        <div
          className="canonical-audit__empty"
          data-testid="canonical-audit-empty-ready"
          role="status"
        >
          <span className="canonical-audit__empty-title">
            Audit store ready &mdash; 0 guarded events recorded yet
          </span>
          <p className="canonical-audit__empty-copy">
            Policy changes, detector restores, breaker trips, verification sign-offs, and guarded PR
            actions will appear here as they happen.
          </p>
        </div>
      ) : visibleEvents.length === 0 ? (
        <div
          className="canonical-audit__empty"
          data-testid="canonical-audit-empty-filtered"
          role="status"
        >
          <span className="canonical-audit__empty-title">No events match this filter</span>
          <p className="canonical-audit__empty-copy">
            {`${events.length} guarded event${events.length === 1 ? '' : 's'} recorded in the audit store, hidden by the active filter.`}
          </p>
          {hasActiveFilter && (
            <Button variant="ghost" size="sm" onClick={handleClearFilters}>
              Clear filters
            </Button>
          )}
        </div>
      ) : (
        <div className="insights-table-region" role="region" aria-label="Canonical audit log table">
          <table className="insights-table">
            <thead>
              <tr>
                {COLUMNS.map((col) => {
                  const isSorted = sortColumn === col.key;
                  const ariaSort: 'ascending' | 'descending' | 'none' = isSorted
                    ? sortDirection
                    : 'none';
                  return (
                    <th key={col.key} scope="col" aria-sort={ariaSort}>
                      <button
                        type="button"
                        className="insights-sort-btn"
                        onClick={() => handleSort(col.key)}
                      >
                        <span>{col.label}</span>
                        <span aria-hidden="true">
                          {isSorted ? (sortDirection === 'ascending' ? '\u25B2' : '\u25BC') : ''}
                        </span>
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {visibleEvents.map((event) => {
                const badge = stateBadgeProps(event.state);
                return (
                  <tr key={event.eventId}>
                    <td className="tnum">{formatEventTime(event.createdAt)}</td>
                    <td>
                      <Badge status="neutral" icon={false}>
                        {event.source}
                      </Badge>
                    </td>
                    <td>{event.actor}</td>
                    <td>{event.summary}</td>
                    <td>
                      <code className="canonical-audit__code" title={event.auditRef}>
                        {event.idempotencyKey}
                      </code>
                    </td>
                    <td>
                      <Badge {...badge} icon={false}>
                        {event.state}
                      </Badge>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {(onOpenFullAuditLog || limit !== undefined) && (
        <div className="canonical-audit__footer">
          <span className="tnum">
            {`Showing ${visibleEvents.length} of ${totalMatching} matching event${totalMatching === 1 ? '' : 's'}`}
          </span>
          {onOpenFullAuditLog && (
            <Button variant="ghost" size="sm" onClick={onOpenFullAuditLog}>
              Open full Audit Log
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
