import React, { useMemo, useState } from 'react';
import type {
  GuardedEventSource,
  GuardedEventState,
} from '../../../shared/contracts/guarded-event.js';
import { useGuardedEventsStore } from '../../store/guarded-events-store.js';
import { Badge, type BadgeProps } from '../ui/index.js';

export type AuditLogSourceFilter = GuardedEventSource | 'all';

const SOURCE_OPTIONS: readonly AuditLogSourceFilter[] = [
  'all',
  'policy',
  'breaker',
  'lucy',
  'pr',
];

const SOURCE_LABELS: Record<AuditLogSourceFilter, string> = {
  all: 'All sources',
  policy: 'Policy',
  breaker: 'Breaker',
  lucy: 'Lucy',
  pr: 'PR',
};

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
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export interface AuditLogMiniViewProps {
  /** Override initial `?source=` filter. */
  initialSource?: AuditLogSourceFilter;
  /** Override initial `auditRef` query filter. */
  initialAuditRef?: string;
  /** Cap visible rows in compact System views (default 25). */
  limit?: number;
}

/**
 * Compact read-only viewer for GuardedEvent records stored in
 * `useGuardedEventsStore`. Designed to embed in `System` today and expand into
 * full `System > Audit Log` in Wave 3 (I-06).
 */
export function AuditLogMiniView({
  initialSource,
  initialAuditRef,
  limit = 25,
}: AuditLogMiniViewProps): React.ReactElement {
  const events = useGuardedEventsStore((state) => state.events);
  const [urlDefaults] = useState(() => readInitialFiltersFromUrl());
  const [sourceFilter, setSourceFilter] = useState<AuditLogSourceFilter>(
    initialSource ?? urlDefaults.source,
  );
  const [auditQuery, setAuditQuery] = useState(initialAuditRef ?? urlDefaults.auditRef);

  const filteredEvents = useMemo(() => {
    const normalizedRef = auditQuery.trim().toLowerCase();
    return events
      .filter((entry) => {
        if (sourceFilter !== 'all' && entry.source !== sourceFilter) return false;
        if (
          normalizedRef
          && !entry.auditRef.toLowerCase().includes(normalizedRef)
          && !entry.eventId.toLowerCase().includes(normalizedRef)
        ) {
          return false;
        }
        return true;
      })
      .slice(0, Math.max(1, limit));
  }, [events, sourceFilter, auditQuery, limit]);

  return (
    <section className="audit-log-mini" aria-label="Audit log" data-testid="audit-log-mini-view">
      <div className="audit-log-mini__header">
        <div className="audit-log-mini__heading">
          <h3 className="audit-log-mini__title">Audit Log</h3>
          <span className="audit-log-mini__count tnum">{`${filteredEvents.length} shown`}</span>
        </div>
        <div className="audit-log-mini__controls">
          <select
            className="audit-log-mini__select"
            aria-label="Filter by source"
            value={sourceFilter}
            onChange={(event) => setSourceFilter(event.target.value as AuditLogSourceFilter)}
          >
            {SOURCE_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {SOURCE_LABELS[option]}
              </option>
            ))}
          </select>
          <input
            type="search"
            className="audit-log-mini__search"
            aria-label="Filter by audit reference"
            placeholder="Filter auditRef…"
            value={auditQuery}
            onChange={(event) => setAuditQuery(event.target.value)}
          />
        </div>
      </div>

      {filteredEvents.length === 0 ? (
        <div className="audit-log-mini__empty" role="status">
          No guarded events match this filter. Policy saves, verification sign-offs, batch
          confirmations, and guarded cancels appear here.
        </div>
      ) : (
        <ul className="audit-log-mini__list">
          {filteredEvents.map((event) => {
            const badge = stateBadgeProps(event.state);
            return (
              <li key={event.eventId} className="audit-log-mini__row">
                <span className="audit-log-mini__time tnum">{formatEventTime(event.createdAt)}</span>
                <Badge status="neutral" icon={false} className="audit-log-mini__source">
                  {event.source}
                </Badge>
                <span className="audit-log-mini__actor">{event.actor}</span>
                <Badge {...badge} icon={false} className="audit-log-mini__state">
                  {event.state}
                </Badge>
                <span className="audit-log-mini__summary">{event.summary}</span>
                <code className="audit-log-mini__ref tnum">{event.auditRef}</code>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
