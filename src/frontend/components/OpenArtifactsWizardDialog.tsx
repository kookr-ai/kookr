import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  KOOKR_RESERVED_PORTS,
  OPEN_ARTIFACTS_MIN_NODE,
  OPEN_ARTIFACTS_RECOMMENDED_PORT,
  OPEN_ARTIFACTS_REPO_URL,
  isOpenArtifactsHarnessId,
  type OpenArtifactsActionError,
  type OpenArtifactsActionRequest,
  type OpenArtifactsActionResult,
  type OpenArtifactsHarnessStatus,
  type OpenArtifactsStatus,
} from '../../shared/contracts/open-artifacts.js';
import {
  emitOpenArtifactsUpdated,
  getJson,
  getOpenArtifactsStatus,
  runOpenArtifactsAction,
} from '../api/index.js';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { useEscapeToClose } from '../hooks/useEscapeToClose.js';
import { ModalPortal } from './ModalPortal.js';
import '../styles/features-r3-dialogs.css';

interface OpenArtifactsWizardDialogProps {
  isOpen: boolean;
  onClose: () => void;
}

const SKELETON_STEPS = [
  'Node.js runtime',
  'Open Artifacts CLI',
  'Local daemon & port',
  'Coding agent plugins',
  'Shared skill',
] as const;

function harnessStateLabel(h: OpenArtifactsHarnessStatus): string {
  if (!h.detected) return 'Not detected';
  if (h.pluginState === 'current') {
    return h.installedVersion ? `Installed v${h.installedVersion}` : 'Installed';
  }
  if (h.pluginState === 'outdated') {
    return h.installedVersion ? `Update available (v${h.installedVersion})` : 'Update available';
  }
  if (h.pluginState === 'unknown') return 'Detected (check manually)';
  return 'Not installed';
}

function actionKey(req: OpenArtifactsActionRequest): string {
  return req.action === 'install-harness' ? `${req.action}:${req.harness}` : req.action;
}

function readinessChipTone(status: OpenArtifactsStatus): 'ok' | 'degraded' | 'neutral' {
  if (status.summary.ready) return 'ok';
  if (status.cliInstalled || status.summary.installedCount > 0) return 'degraded';
  return 'neutral';
}

/**
 * Guided setup wizard for Open Artifacts: detects Node.js, the global CLI,
 * daemon/port status (warning on Kookr port 4800/4801 collisions), supported
 * agent harness plugins, and the shared `~/.agents/skills` fallback.
 */
export function OpenArtifactsWizardDialog({ isOpen, onClose }: OpenArtifactsWizardDialogProps) {
  if (!isOpen) return null;
  return <OpenArtifactsWizardDialogBody onClose={onClose} />;
}

function OpenArtifactsWizardDialogBody({ onClose }: { onClose: () => void }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const requestSeqRef = useRef(0);

  const [status, setStatus] = useState<OpenArtifactsStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'ok' | 'warn' | 'blocked' | 'error';
    message: string;
    manualCommands?: string[];
  } | null>(null);
  const [showManualId, setShowManualId] = useState<Record<string, boolean>>({});
  const busy = busyKey !== null;

  useEscapeToClose(() => {
    if (!busy) onClose();
  });
  useDialogFocus({ dialogRef, initialFocusRef: closeButtonRef });

  const load = useCallback(async (opts?: { fresh?: boolean }) => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const next = opts?.fresh
        ? await getJson<OpenArtifactsStatus>('/api/open-artifacts/status?fresh=1')
        : await getOpenArtifactsStatus();
      if (seq !== requestSeqRef.current) return;
      setStatus(next);
      emitOpenArtifactsUpdated(next);
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === requestSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      requestSeqRef.current += 1;
    };
  }, [load]);

  async function run(req: OpenArtifactsActionRequest) {
    if (busyKey !== null) return;
    const seq = ++requestSeqRef.current;
    const key = actionKey(req);
    setLoading(false);
    setLoadError(null);
    setBusyKey(key);
    setFeedback(null);
    try {
      const { ok, body } = await runOpenArtifactsAction(req);
      if (seq !== requestSeqRef.current) return;
      if (ok && body && 'status' in body) {
        const result = body as OpenArtifactsActionResult;
        setStatus(result.openArtifacts);
        emitOpenArtifactsUpdated(result.openArtifacts);
        setFeedback({
          kind: result.status,
          message: result.message,
          ...(result.manualCommands?.length ? { manualCommands: result.manualCommands } : {}),
        });
      } else {
        const err = body as OpenArtifactsActionError | null;
        if (err?.openArtifacts) {
          setStatus(err.openArtifacts);
          emitOpenArtifactsUpdated(err.openArtifacts);
        }
        setFeedback({
          kind: 'error',
          message: err?.error ?? 'Setup action failed. Check server logs or run the manual command below.',
          ...(err?.manualCommands?.length ? { manualCommands: err.manualCommands } : {}),
        });
      }
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      setFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (seq === requestSeqRef.current) setBusyKey(null);
    }
  }

  function toggleManual(id: string) {
    setShowManualId((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  const portConflict = Boolean(status?.daemon.portConflictWithKookr);

  return (
    <ModalPortal>
      <div
        className="dialog-overlay r3-dialog-overlay open-artifacts-dialog-overlay"
        onClick={(e) => {
          if (e.target === e.currentTarget && !busy) onClose();
        }}
      >
        <div
          ref={dialogRef}
          className="dialog r3-dialog open-artifacts-wizard-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="open-artifacts-wizard-title"
          tabIndex={-1}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="r3-dialog__header">
            <div className="r3-dialog__heading">
              <div className="r3-dialog__title-row">
                <h3 id="open-artifacts-wizard-title" className="r3-dialog__title">
                  Open Artifacts Setup
                </h3>
                {status && (
                  <span
                    className={`r3-chip r3-chip--${readinessChipTone(status)} open-artifacts-ready-pill`}
                  >
                    {status.summary.installedCount} / {status.summary.totalDetectedInstallable} Ready
                  </span>
                )}
              </div>
            </div>
            <div className="r3-dialog__header-actions">
              <button
                ref={closeButtonRef}
                type="button"
                className="r3-dialog__close"
                onClick={onClose}
                disabled={busy}
                aria-label="Close Open Artifacts setup wizard"
              >
                &times;
              </button>
            </div>
          </div>

          <div className="r3-dialog__body">
            <p className="open-artifacts-intro">
              Use{' '}
              <a href={OPEN_ARTIFACTS_REPO_URL} target="_blank" rel="noopener noreferrer">
                Open Artifacts
              </a>{' '}
              for local, editable slides, UI designs, whiteboards, spreadsheets, dashboards, docs,
              and motion across your coding agents — no cloud account or Docker required.
            </p>

            {loading && !status && (
              <div
                className="open-artifacts-skeleton"
                role="status"
                aria-busy="true"
                aria-live="polite"
              >
                <p className="open-artifacts-skeleton__status">
                  Checking your machine for Open Artifacts…
                </p>
                {SKELETON_STEPS.map((label) => (
                  <div
                    key={label}
                    className="open-artifacts-skeleton__card"
                    aria-hidden="true"
                  >
                    <div className="open-artifacts-skeleton__lines">
                      <div className="open-artifacts-skeleton__bar open-artifacts-skeleton__bar--title" />
                      <div className="open-artifacts-skeleton__bar open-artifacts-skeleton__bar--meta" />
                    </div>
                    <div className="open-artifacts-skeleton__bar open-artifacts-skeleton__bar--pill" />
                  </div>
                ))}
              </div>
            )}

            {loadError && (
              <div className="open-artifacts-feedback open-artifacts-feedback--error" role="alert">
                <strong>Could not detect Open Artifacts:</strong> {loadError}
              </div>
            )}

            {feedback && (
              <div
                className={`open-artifacts-feedback open-artifacts-feedback--${feedback.kind}`}
                role={feedback.kind === 'error' ? 'alert' : 'status'}
              >
                <div>{feedback.message}</div>
                {feedback.manualCommands && feedback.manualCommands.length > 0 && (
                  <ul className="toolkit-does">
                    {feedback.manualCommands.map((cmd) => (
                      <li key={cmd}>
                        <code>{cmd}</code>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {status && (
              <div className="open-artifacts-steps">
                {/* Step 1: Node.js */}
                <section className="open-artifacts-step">
                  <div className="open-artifacts-step-row">
                    <div>
                      <div className="open-artifacts-step-title">1. Node.js runtime</div>
                      <div className="open-artifacts-step-meta">
                        Detected v{status.nodeVersion} (requires &gt;= {OPEN_ARTIFACTS_MIN_NODE})
                      </div>
                    </div>
                    <span
                      className={`open-artifacts-badge open-artifacts-badge--${status.nodeOk ? 'ok' : 'warn'}`}
                    >
                      {status.nodeOk ? 'Ready' : 'Upgrade needed'}
                    </span>
                  </div>
                </section>

                {/* Step 2: Global CLI */}
                <section className="open-artifacts-step">
                  <div className="open-artifacts-step-row">
                    <div>
                      <div className="open-artifacts-step-title">2. Open Artifacts CLI</div>
                      <div className="open-artifacts-step-meta">
                        {status.cliInstalled
                          ? `Installed v${status.cliVersion ?? 'unknown'}${status.cliPath ? ` (${status.cliPath})` : ''}`
                          : `Not installed — installs ${status.manualCliCommand}`}
                      </div>
                    </div>
                    <div className="open-artifacts-step-actions">
                      {status.cliInstalled ? (
                        <span className="open-artifacts-badge open-artifacts-badge--ok">
                          Installed
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="r3-btn r3-btn--primary r3-btn--sm"
                          onClick={() => void run({ action: 'install-cli' })}
                          disabled={busy || !status.nodeOk}
                        >
                          {busyKey === 'install-cli' ? 'Installing…' : 'Install CLI'}
                        </button>
                      )}
                    </div>
                  </div>
                  {!status.cliInstalled && (
                    <div className="open-artifacts-manual">
                      <code>{status.manualCliCommand}</code>
                    </div>
                  )}
                </section>

                {/* Step 3: Local daemon & port */}
                <section className="open-artifacts-step">
                  <div className="open-artifacts-step-row">
                    <div>
                      <div className="open-artifacts-step-title">3. Local daemon &amp; port</div>
                      <div className="open-artifacts-step-meta">
                        {status.daemon.running && status.daemon.url ? (
                          <>
                            Running at{' '}
                            <a href={status.daemon.url} target="_blank" rel="noopener noreferrer">
                              {status.daemon.url}
                            </a>
                            {status.daemon.version ? ` (v${status.daemon.version})` : ''}
                          </>
                        ) : status.cliInstalled ? (
                          'Stopped (starts automatically when an agent uses Open Artifacts).'
                        ) : (
                          'Available after installing the CLI.'
                        )}
                      </div>
                    </div>
                    <div className="open-artifacts-step-actions">
                      {status.cliInstalled && (
                        <>
                          {portConflict && (
                            <button
                              type="button"
                              className="r3-btn r3-btn--primary r3-btn--sm"
                              onClick={() =>
                                void run({
                                  action: 'configure-port',
                                  port: OPEN_ARTIFACTS_RECOMMENDED_PORT,
                                })
                              }
                              disabled={busy}
                            >
                              {busyKey === 'configure-port'
                                ? 'Updating…'
                                : `Use port ${OPEN_ARTIFACTS_RECOMMENDED_PORT}`}
                            </button>
                          )}
                          <button
                            type="button"
                            className="r3-btn r3-btn--secondary r3-btn--sm"
                            onClick={() =>
                              void run({
                                action: status.daemon.running ? 'restart-daemon' : 'start-daemon',
                              })
                            }
                            disabled={busy}
                          >
                            {busyKey === 'start-daemon' || busyKey === 'restart-daemon'
                              ? 'Working…'
                              : status.daemon.running
                                ? 'Restart daemon'
                                : 'Start daemon'}
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                  {portConflict && (
                    <div className="open-artifacts-warning" role="status">
                      Port conflict: Open Artifacts is using or configured for a Kookr port (
                      {KOOKR_RESERVED_PORTS.join(' / ')}). Move it to{' '}
                      <code>{OPEN_ARTIFACTS_RECOMMENDED_PORT}</code>:
                      <div className="open-artifacts-manual">
                        <code>{status.recommendedPortCommand}</code>
                      </div>
                    </div>
                  )}
                </section>

                {/* Step 4: Agent harnesses */}
                <section className="open-artifacts-step">
                  <div className="open-artifacts-step-title">4. Coding agent plugins</div>
                  <div className="open-artifacts-step-meta">
                    {status.summary.installedCount} of {status.summary.totalDetectedInstallable}{' '}
                    detected installable harness
                    {status.summary.totalDetectedInstallable === 1 ? '' : 'es'} configured.
                  </div>
                  <ul className="open-artifacts-harness-list">
                    {status.harnesses.map((h) => {
                      const key = `install-harness:${h.id}`;
                      const installed = h.pluginState === 'current';
                      const showManual = Boolean(showManualId[h.id]);
                      return (
                        <li key={h.id} className="open-artifacts-harness-row">
                          <div className="open-artifacts-harness-main">
                            <div>
                              <div className="open-artifacts-harness-name">
                                {h.title}
                                {h.detectedBy && (
                                  <span className="open-artifacts-harness-source">
                                    ({h.detectedBy})
                                  </span>
                                )}
                              </div>
                              <div className="open-artifacts-step-meta">
                                {harnessStateLabel(h)}
                                {h.note ? ` · ${h.note}` : ''}
                              </div>
                            </div>
                            <div className="open-artifacts-step-actions">
                              {h.installable && !installed && isOpenArtifactsHarnessId(h.id) && (
                                <button
                                  type="button"
                                  className="r3-btn r3-btn--primary r3-btn--sm"
                                  onClick={() => {
                                    if (isOpenArtifactsHarnessId(h.id)) {
                                      void run({ action: 'install-harness', harness: h.id });
                                    }
                                  }}
                                  disabled={busy || !status.nodeOk}
                                >
                                  {busyKey === key
                                    ? 'Installing…'
                                    : h.pluginState === 'outdated'
                                      ? 'Update'
                                      : 'Install'}
                                </button>
                              )}
                              {installed && (
                                <span className="open-artifacts-badge open-artifacts-badge--ok">
                                  Ready
                                </span>
                              )}
                              {h.manualCommands.length > 0 && (
                                <button
                                  type="button"
                                  className="linkish"
                                  onClick={() => toggleManual(h.id)}
                                  aria-expanded={showManual}
                                >
                                  {showManual ? 'Hide commands' : 'Manual'}
                                </button>
                              )}
                            </div>
                          </div>
                          {showManual && h.manualCommands.length > 0 && (
                            <ul className="toolkit-does">
                              {h.manualCommands.map((cmd) => (
                                <li key={cmd}>
                                  <code>{cmd}</code>
                                </li>
                              ))}
                            </ul>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </section>

                {/* Step 5: Shared skill */}
                <section className="open-artifacts-step">
                  <div className="open-artifacts-step-row">
                    <div>
                      <div className="open-artifacts-step-title">
                        5. Shared skill (<code>~/.agents/skills</code>)
                      </div>
                      <div className="open-artifacts-step-meta">
                        {status.sharedSkillInstalled
                          ? `Installed${status.sharedSkillVersion ? ` v${status.sharedSkillVersion}` : ''} — fallback for OpenCode 1.x, Gemini CLI, and other agents.`
                          : 'Optional CLI-based skill for agents without a native Open Artifacts plugin.'}
                      </div>
                    </div>
                    <div className="open-artifacts-step-actions">
                      {status.sharedSkillInstalled ? (
                        <span className="open-artifacts-badge open-artifacts-badge--ok">
                          Installed
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="r3-btn r3-btn--secondary r3-btn--sm"
                          onClick={() => void run({ action: 'install-shared-skill' })}
                          disabled={busy || !status.nodeOk}
                        >
                          {busyKey === 'install-shared-skill' ? 'Installing…' : 'Install skill'}
                        </button>
                      )}
                    </div>
                  </div>
                </section>
              </div>
            )}
          </div>

          <div className="r3-dialog__footer">
            <button
              type="button"
              className="r3-btn r3-btn--secondary"
              onClick={() => void load({ fresh: true })}
              disabled={loading || busy}
            >
              {loading ? 'Checking…' : 'Re-check'}
            </button>
            <button
              type="button"
              className="r3-btn r3-btn--primary"
              onClick={onClose}
              disabled={busy}
            >
              Done
            </button>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
