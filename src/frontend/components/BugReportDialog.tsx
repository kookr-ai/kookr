import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { BugReportBundle } from '../bug-report-bundle.js';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { useEscapeToClose } from '../hooks/useEscapeToClose.js';
import '../styles/features-r3-dialogs.css';

interface Props {
  bundle: BugReportBundle;
  serialized: string;
  note: string;
  onNoteChange: (note: string) => void;
  onClose: () => void;
}

const REDACTED_MARKER_RE = /\[redacted[^\]]*\]/g;

async function copyTextWithFallback(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall through to execCommand fallback for restricted clipboard contexts.
    }
  }
  if (typeof document !== 'undefined') {
    const helper = document.createElement('textarea');
    helper.value = text;
    helper.setAttribute('readonly', '');
    helper.style.position = 'fixed';
    helper.style.opacity = '0';
    helper.style.pointerEvents = 'none';
    document.body.appendChild(helper);
    helper.select();
    try {
      const ok = document.execCommand?.('copy');
      if (ok) return;
    } finally {
      document.body.removeChild(helper);
    }
  }
  throw new Error('Clipboard copy failed — select the JSON preview and copy manually.');
}

export function BugReportDialog({ bundle, serialized, note, onNoteChange, onClose }: Props) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const previousSerializedRef = useRef(serialized);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied'>('idle');
  const [copyError, setCopyError] = useState<string | null>(null);
  const [editableJson, setEditableJson] = useState(serialized);

  const byteCount = useMemo(() => new TextEncoder().encode(editableJson).byteLength, [editableJson]);
  const redactedMarkerCount = useMemo(
    () => editableJson.match(REDACTED_MARKER_RE)?.length ?? 0,
    [editableJson],
  );
  const branchRedacted = bundle.source.branch === '[redacted branch]';

  useEffect(() => {
    setEditableJson((current) => {
      const previousSerialized = previousSerializedRef.current;
      previousSerializedRef.current = serialized;
      return current === previousSerialized ? serialized : current;
    });
  }, [serialized]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useDialogFocus({ dialogRef, initialFocusRef: closeButtonRef });
  useEscapeToClose(onClose);

  function download() {
    setDownloadError(null);
    try {
      const blob = new Blob([editableJson], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `kookr-bug-report-${bundle.generatedAt.replace(/[:.]/g, '-')}.json`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : 'Download failed');
    }
  }

  async function copyJson() {
    setCopyError(null);
    try {
      await copyTextWithFallback(editableJson);
      setCopyState('copied');
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopyState('idle');
        copyTimerRef.current = null;
      }, 2000);
    } catch (err) {
      setCopyState('idle');
      setCopyError(err instanceof Error ? err.message : 'Copy failed');
    }
  }

  return (
    <div className="dialog-overlay r3-dialog-overlay" onClick={onClose}>
      <div
        className="bug-report-dialog dialog r3-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={dialogRef}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="r3-dialog__header bug-report-header">
          <div className="r3-dialog__heading">
            <h2 id={titleId} className="r3-dialog__title">
              Bug Report
            </h2>
            <p className="r3-dialog__subtitle">{bundle.triage.summary}</p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="r3-dialog__close"
            onClick={onClose}
            aria-label="Close bug report"
          >
            &times;
          </button>
        </div>

        <div className="r3-dialog__body">
          <label className="bug-report-field">
            <span>Note</span>
            <textarea
              className="r3-textarea"
              value={note}
              onChange={(event) => onNoteChange(event.target.value)}
              rows={3}
              placeholder="What did you expect to happen?"
            />
          </label>

          <div className="bug-report-summary" role="group" aria-label="Capture and redaction summary">
            {branchRedacted && (
              <span className="r3-chip r3-chip--ok">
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
                  <path d="M8 1.5l5 2v4.2c0 3.2-2.1 5.6-5 6.8-2.9-1.2-5-3.6-5-6.8V3.5l5-2z" />
                  <path d="M5.75 8l1.6 1.6 3-3.1" />
                </svg>
                Branch redacted
              </span>
            )}
            {bundle.redaction.applied.length > 0 && (
              <span className="r3-chip r3-chip--ok">
                {bundle.redaction.policy} ({bundle.redaction.applied.length} rules)
              </span>
            )}
            {redactedMarkerCount > 0 && (
              <span className="r3-chip r3-chip--ok">
                {redactedMarkerCount} redacted marker{redactedMarkerCount === 1 ? '' : 's'}
              </span>
            )}
            {bundle.captureDiagnostics.truncationApplied && (
              <span className="r3-chip r3-chip--degraded">Truncated to limit</span>
            )}
            <span className={`r3-chip ${bundle.alerts.length > 0 ? 'r3-chip--info' : 'r3-chip--neutral'}`}>
              {bundle.alerts.length} alerts
            </span>
            <span className="r3-chip r3-chip--neutral">
              {bundle.wireObservations.length} wire observations
            </span>
            <span className="r3-chip r3-chip--neutral">
              {bundle.fleetSummary.totalAgents} agents summarized
            </span>
            <span className="r3-chip r3-chip--neutral">{byteCount} bytes</span>
          </div>

          {downloadError && (
            <div className="bug-report-error" role="alert">
              {downloadError}
            </div>
          )}
          {copyError && (
            <div className="bug-report-error" role="alert">
              {copyError}
            </div>
          )}

          <div className="bug-report-preview-group">
            <label className="bug-report-preview-label" htmlFor="bug-report-preview">
              Preview and redact JSON
            </label>
            <textarea
              id="bug-report-preview"
              className="bug-report-preview"
              value={editableJson}
              onChange={(event) => setEditableJson(event.target.value)}
              spellCheck={false}
              tabIndex={0}
            />
          </div>
        </div>

        <div className="r3-dialog__footer bug-report-actions">
          <button
            type="button"
            className={`r3-btn ${copyState === 'copied' ? 'r3-btn--copied' : 'r3-btn--secondary'}`}
            onClick={() => void copyJson()}
          >
            {copyState === 'copied' ? 'Copied!' : 'Copy JSON'}
          </button>
          <div className="r3-dialog__footer-group">
            <button type="button" className="r3-btn r3-btn--secondary" onClick={onClose}>
              Close
            </button>
            <button type="button" className="r3-btn r3-btn--primary" onClick={download}>
              Download JSON
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
