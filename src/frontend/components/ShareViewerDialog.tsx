// --- Owner Share dialog (#808 control surface, #811 scope picker + expiry) ---
//
// Create / list / revoke read-only viewer links. The owner picks a scope (the
// whole dashboard, or a single project) and an optional expiry, then copies the
// one-time handoff URL. Project-scoped links are minted only once both data
// channels enforce scope (dashboard #809 + terminal #810); the server still
// re-validates the scope on create. The raw token is shown exactly once.

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';

import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { useEscapeToClose } from '../hooks/useEscapeToClose.js';
import { useKookrStore } from '../store/useStore.js';
import {
  createViewerLink,
  listViewerLinks,
  revokeViewerLink,
  type CreatedViewerLink,
  type ViewerGrantSummary,
  type ViewerScope,
  type ViewerLinksResponse,
} from '../viewer-share-api.js';
import '../styles/features-r3-dialogs.css';

interface Props {
  onClose: () => void;
  /** Optional shortcut to jump to Settings -> Session Sharing when relay sharing is disabled. */
  onOpenSharingSettings?: () => void;
}

type ScopeKind = 'all' | 'projects';

/** Expiry presets → milliseconds from now (null = never expires). */
const EXPIRY_PRESETS: ReadonlyArray<{ value: string; label: string; ms: number | null }> = [
  { value: 'never', label: 'Never', ms: null },
  { value: '1h', label: '1 hour', ms: 60 * 60 * 1000 },
  { value: '24h', label: '24 hours', ms: 24 * 60 * 60 * 1000 },
  { value: '7d', label: '7 days', ms: 7 * 24 * 60 * 60 * 1000 },
  { value: '30d', label: '30 days', ms: 30 * 24 * 60 * 60 * 1000 },
];

/**
 * Returns true when `/api/share/viewers` rejects with the relay-sharing-off
 * sentinel (`share-feature-disabled`, HTTP 503). Kept as a pure helper so the
 * dialog can swap raw error slugs for a calm notice and disable creation upfront.
 */
export function isShareFeatureDisabledError(err: unknown): boolean {
  if (typeof err === 'string') return err.includes('share-feature-disabled');
  if (err && typeof err === 'object') {
    const message =
      'message' in err && typeof (err as { message?: unknown }).message === 'string'
        ? (err as { message: string }).message
        : '';
    if (message.includes('share-feature-disabled')) return true;
    const status = 'status' in err ? (err as { status?: unknown }).status : undefined;
    if (status === 503 && message.toLowerCase().includes('disabled')) return true;
  }
  return false;
}

function grantStatus(grant: ViewerLinksResponse['grants'][number]): 'revoked' | 'expired' | 'active' {
  if (grant.revokedAt) return 'revoked';
  if (grant.expiresAt && Date.parse(grant.expiresAt) <= Date.now()) return 'expired';
  return 'active';
}

export function describeScope(scope: ViewerScope, nameById: Map<string, string>): string {
  if (scope.kind === 'all') return 'Whole dashboard';
  const names = scope.projectIds.map((id) => nameById.get(id) ?? id);
  return names.length ? `Project: ${names.join(', ')}` : 'No projects';
}

/** Human, coarse-grained duration for the created-link confirmation. */
function humanizeDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) {
    const m = Math.max(1, minutes);
    return `${m} minute${m === 1 ? '' : 's'}`;
  }
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'}`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'}`;
}

/**
 * Unambiguous lifetime text for the one-time created-link confirmation. Pairs a
 * coarse relative lifetime with a locale-formatted absolute instant so a
 * finite link is clear across locales; a link with no expiry reads "Never
 * expires". Reads only `expiresAt` — the raw token is never touched.
 */
export function describeExpiry(grant: ViewerGrantSummary): string {
  if (!grant.expiresAt) return 'Never expires';
  const expiresMs = Date.parse(grant.expiresAt);
  // A present-but-unparseable timestamp still means the link expires — we just
  // can't say when. Don't mislead the owner into thinking it never expires.
  if (Number.isNaN(expiresMs)) return 'Expiry unknown';
  const absolute = new Date(expiresMs).toLocaleString();
  const remainingMs = expiresMs - Date.now();
  if (remainingMs <= 0) return `Expired (${absolute})`;
  return `Expires in ${humanizeDuration(remainingMs)} (${absolute})`;
}

function timeAgo(iso: string): string {
  const diffMs = Date.now() - Date.parse(iso);
  if (Number.isNaN(diffMs)) return '';
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** Earliest connectedAt for a grant across the roster, if any connection exists. */
function connectionSince(roster: ViewerLinksResponse['roster'], grantId: string): string | null {
  const times = roster
    .filter((r) => r.grantId === grantId)
    .map((r) => Date.parse(r.connectedAt))
    .filter((t) => !Number.isNaN(t));
  if (!times.length) return null;
  return new Date(Math.min(...times)).toISOString();
}

/** How many viewers are connected to a grant right now (0 when none). */
export function watchingCount(roster: ViewerLinksResponse['roster'], grantId: string): number {
  return roster.reduce((n, r) => (r.grantId === grantId ? n + 1 : n), 0);
}

/** Live "N watching" label for a grant, or null when nobody is connected. */
export function watchingLabel(roster: ViewerLinksResponse['roster'], grantId: string): string | null {
  const n = watchingCount(roster, grantId);
  return n < 1 ? null : `${n} watching`;
}

export function ShareViewerDialog({ onClose, onOpenSharingSettings }: Props) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const labelInputRef = useRef<HTMLInputElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  const projectSummaries = useKookrStore((s) => s.projectSummaries);
  const nameById = useMemo(
    () => new Map(projectSummaries.map((p) => [p.project, p.displayName] as const)),
    [projectSummaries],
  );

  const [data, setData] = useState<ViewerLinksResponse | null>(null);
  const [featureDisabled, setFeatureDisabled] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const [scopeKind, setScopeKind] = useState<ScopeKind>('all');
  const [scopeProject, setScopeProject] = useState<string>('');
  const [expiry, setExpiry] = useState<string>('never');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [justCreated, setJustCreated] = useState<CreatedViewerLink | null>(null);
  const [copied, setCopied] = useState(false);

  useDialogFocus({ dialogRef, initialFocusRef: labelInputRef });
  useEscapeToClose(onClose);

  // Move focus off the label input if the initial fetch disables the form.
  useEffect(() => {
    if (!featureDisabled) return;
    if (document.activeElement === labelInputRef.current || document.activeElement === document.body) {
      closeButtonRef.current?.focus();
    }
  }, [featureDisabled]);

  // Default the project select to the first available project once summaries load.
  useEffect(() => {
    if (!scopeProject && projectSummaries.length > 0) {
      setScopeProject(projectSummaries[0].project);
    }
  }, [projectSummaries, scopeProject]);

  const refresh = useCallback(async () => {
    try {
      setData(await listViewerLinks());
      setFeatureDisabled(false);
      setLoadError(null);
    } catch (err) {
      if (isShareFeatureDisabledError(err)) {
        setFeatureDisabled(true);
        setLoadError(null);
        setActionError(null);
        return;
      }
      setFeatureDisabled(false);
      setLoadError(err instanceof Error ? err.message : 'Failed to load viewer links');
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const controlsDisabled = busy || featureDisabled;
  const projectsScopeUnavailable = scopeKind === 'projects' && projectSummaries.length === 0;

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (controlsDisabled) return;

    let scope: ViewerScope;
    if (scopeKind === 'projects') {
      if (!scopeProject) {
        setActionError('Pick a project to scope the link to.');
        return;
      }
      scope = { kind: 'projects', projectIds: [scopeProject] };
    } else {
      scope = { kind: 'all' };
    }

    const preset = EXPIRY_PRESETS.find((p) => p.value === expiry);
    const expiresAt = preset?.ms != null ? new Date(Date.now() + preset.ms).toISOString() : undefined;

    setBusy(true);
    setActionError(null);
    try {
      const created = await createViewerLink({
        label: label.trim() || 'Viewer link',
        scope,
        ...(expiresAt ? { expiresAt } : {}),
      });
      setJustCreated(created);
      setCopied(false);
      setLabel('');
      await refresh();
    } catch (err) {
      if (isShareFeatureDisabledError(err)) {
        setFeatureDisabled(true);
        setActionError(null);
      } else {
        setActionError(err instanceof Error ? err.message : 'Failed to create viewer link');
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleRevoke(id: string) {
    if (controlsDisabled) return;
    setBusy(true);
    setActionError(null);
    try {
      await revokeViewerLink(id);
      if (justCreated?.grant.id === id) setJustCreated(null);
      await refresh();
    } catch (err) {
      if (isShareFeatureDisabledError(err)) {
        setFeatureDisabled(true);
        setActionError(null);
      } else {
        setActionError(err instanceof Error ? err.message : 'Failed to revoke viewer link');
      }
    } finally {
      setBusy(false);
    }
  }

  async function copyHandoffUrl() {
    if (!justCreated) return;
    try {
      await navigator.clipboard.writeText(justCreated.handoffUrl);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="dialog-overlay r3-dialog-overlay" onClick={onClose}>
      <div
        className="share-viewer-dialog dialog r3-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={dialogRef}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="r3-dialog__header">
          <div className="r3-dialog__heading">
            <h2 id={titleId} className="r3-dialog__title">
              Share read-only view
            </h2>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="r3-dialog__close"
            onClick={onClose}
            aria-label="Close share viewer dialog"
          >
            &times;
          </button>
        </div>

        <div className="r3-dialog__body">
          <p className="share-viewer-dialog__intro">
            Create a link that gives someone a live, read-only view. They cannot launch, stop, or type
            into anything. Pick a scope and an optional expiry; revoke a link any time.
          </p>

          {featureDisabled && (
            <div
              className="r3-notice r3-notice--info share-viewer-dialog__disabled-notice"
              role="status"
            >
              <div className="r3-notice__content">
                <svg
                  className="r3-icon"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="8" cy="8" r="6.5" />
                  <path d="M8 7.25v3.5" />
                  <path d="M8 4.75h.01" />
                </svg>
                <span>
                  Relay sharing is disabled — enable it in Settings → Session Sharing before creating
                  read-only viewer links.
                </span>
              </div>
              {onOpenSharingSettings && (
                <button
                  type="button"
                  className="r3-btn r3-btn--secondary r3-btn--sm"
                  onClick={onOpenSharingSettings}
                >
                  Open Settings → Sharing
                </button>
              )}
            </div>
          )}

          <form
            className={`share-viewer-dialog__form${featureDisabled ? ' is-disabled' : ''}`}
            onSubmit={handleCreate}
            aria-disabled={featureDisabled || undefined}
          >
            <div className="share-viewer-dialog__field">
              <label htmlFor={`${titleId}-label`}>Label</label>
              <input
                id={`${titleId}-label`}
                className="r3-input"
                ref={labelInputRef}
                type="text"
                value={label}
                placeholder="e.g. Alice (read-only)"
                onChange={(e) => setLabel(e.target.value)}
                disabled={controlsDisabled}
              />
            </div>

            <div className="share-viewer-dialog__field">
              <span className="share-viewer-dialog__field-label" id={`${titleId}-scope-label`}>
                Scope
              </span>
              <div
                className="share-viewer-dialog__scope"
                role="radiogroup"
                aria-labelledby={`${titleId}-scope-label`}
              >
                <label
                  className={`share-viewer-dialog__scope-option${scopeKind === 'all' ? ' is-selected' : ''}${controlsDisabled ? ' is-disabled' : ''}`}
                >
                  <input
                    type="radio"
                    name={`${titleId}-scope`}
                    value="all"
                    checked={scopeKind === 'all'}
                    onChange={() => setScopeKind('all')}
                    disabled={controlsDisabled}
                  />
                  Whole dashboard
                </label>
                <label
                  className={`share-viewer-dialog__scope-option${scopeKind === 'projects' ? ' is-selected' : ''}${controlsDisabled ? ' is-disabled' : ''}`}
                >
                  <input
                    type="radio"
                    name={`${titleId}-scope`}
                    value="projects"
                    checked={scopeKind === 'projects'}
                    onChange={() => setScopeKind('projects')}
                    disabled={controlsDisabled}
                  />
                  A project
                </label>
                {scopeKind === 'projects' && (
                  <select
                    className="r3-select share-viewer-dialog__scope-select"
                    aria-label="Project to share"
                    value={scopeProject}
                    onChange={(e) => setScopeProject(e.target.value)}
                    disabled={controlsDisabled || projectSummaries.length === 0}
                  >
                    {projectSummaries.length === 0 && <option value="">No projects available</option>}
                    {projectSummaries.map((p) => (
                      <option key={p.project} value={p.project}>
                        {p.displayName}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>

            <div className="share-viewer-dialog__field">
              <label htmlFor={`${titleId}-expiry`}>Expires</label>
              <select
                id={`${titleId}-expiry`}
                className="r3-select"
                value={expiry}
                onChange={(e) => setExpiry(e.target.value)}
                disabled={controlsDisabled}
              >
                {EXPIRY_PRESETS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="share-viewer-dialog__submit-row">
              <button
                type="submit"
                className="r3-btn r3-btn--primary"
                disabled={controlsDisabled || projectsScopeUnavailable}
              >
                Create viewer link
              </button>
            </div>
          </form>

          {justCreated && (
            <div className="share-viewer-dialog__created" role="status">
              <p>
                Copy this link now — the token is shown <strong>only once</strong>:
              </p>
              <p className="share-viewer-dialog__created-summary">
                {describeScope(justCreated.grant.scope, nameById)} · {describeExpiry(justCreated.grant)}
              </p>
              <div className="share-viewer-dialog__url-row">
                <input
                  className="r3-input"
                  type="text"
                  readOnly
                  value={justCreated.handoffUrl}
                  aria-label="Viewer handoff URL"
                />
                <button
                  type="button"
                  className={`r3-btn r3-btn--sm ${copied ? 'r3-btn--copied' : 'r3-btn--secondary'}`}
                  onClick={copyHandoffUrl}
                >
                  {copied ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>
          )}

          {actionError && (
            <p className="share-viewer-dialog__error" role="alert">
              {actionError}
            </p>
          )}
          {loadError && (
            <p className="share-viewer-dialog__error" role="alert">
              {loadError}
            </p>
          )}

          <section className="share-viewer-dialog__section" aria-label="Viewer links">
            <h3 className="share-viewer-dialog__section-title">Viewer links</h3>
            {featureDisabled && (
              <p className="share-viewer-dialog__empty">
                Viewer links are unavailable while relay sharing is disabled.
              </p>
            )}
            {!featureDisabled && !data && !loadError && (
              <p className="share-viewer-dialog__empty" role="status">
                Loading…
              </p>
            )}
            {!featureDisabled && data && data.grants.length === 0 && (
              <p className="share-viewer-dialog__empty">No viewer links created yet.</p>
            )}
            {!featureDisabled && data && data.grants.length > 0 && (
              <ul className="share-viewer-dialog__list">
                {data.grants.map((grant) => {
                  const status = grantStatus(grant);
                  const since = status === 'active' ? connectionSince(data.roster, grant.id) : null;
                  const watching = status === 'active' ? watchingLabel(data.roster, grant.id) : null;
                  return (
                    <li key={grant.id} className={`share-viewer-dialog__item is-${status}`}>
                      <span className="share-viewer-dialog__item-main">
                        <span className="share-viewer-dialog__item-label">{grant.label}</span>
                        <span className="share-viewer-dialog__item-scope">
                          {describeScope(grant.scope, nameById)}
                        </span>
                      </span>
                      <span className="share-viewer-dialog__item-status">
                        {status}
                        {since ? ` · connected ${timeAgo(since)}` : ''}
                        {watching ? ` · ${watching}` : ''}
                        {status === 'active' && grant.expiresAt
                          ? ` · expires ${timeAgo(grant.expiresAt) === 'just now' ? 'soon' : new Date(grant.expiresAt).toLocaleDateString()}`
                          : ''}
                      </span>
                      {status === 'active' && (
                        <button
                          type="button"
                          className="r3-btn r3-btn--danger-subtle r3-btn--sm"
                          onClick={() => handleRevoke(grant.id)}
                          disabled={controlsDisabled}
                        >
                          Revoke
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>

        <div className="r3-dialog__footer r3-dialog__footer--end share-viewer-dialog__actions">
          <button type="button" className="r3-btn r3-btn--secondary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
