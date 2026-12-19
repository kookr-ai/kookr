import { useRef, useState } from 'react';
import { useKookrStore } from '../store/useStore.js';
import { useShallow } from 'zustand/react/shallow';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { useEscapeToClose } from '../hooks/useEscapeToClose.js';
import type { ClientMessage } from '../../shared/protocol.js';

interface Props {
  /** Returns false when the message could not be sent (socket not open). */
  send: (msg: ClientMessage) => boolean | void;
  /** Number of known projects — shown in the confirmation dialog. */
  projectCount: number;
}

interface SweepConfirmDialogProps {
  projectCount: number;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * Confirm surface for the global worktree sweep. Mounted only while open so
 * Escape-to-close and the focus trap attach for the dialog lifetime only —
 * same pattern as ConfirmDialog.
 */
function SweepConfirmDialog({ projectCount, onCancel, onConfirm }: SweepConfirmDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  useEscapeToClose(onCancel);
  useDialogFocus({ dialogRef, initialFocusRef: cancelButtonRef });

  return (
    <div
      ref={dialogRef}
      className="sweep-confirm-backdrop"
      data-testid="sweep-confirm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sweep-confirm-title"
    >
      <div className="sweep-confirm-dialog">
        <h3 className="sweep-confirm-title" id="sweep-confirm-title">
          Sweep merged worktrees
        </h3>
        <p>
          Kookr will visit <strong>{projectCount}</strong> known project(s) and remove worktrees
          whose branches are fully merged into their baseline or have no unique patches after a
          squash merge. Dirty, generated-only, stale, or busy worktrees are reported but skipped.
        </p>
        <p className="sweep-confirm-hint">
          Deleted branches remain recoverable via <code>git reflog</code> in each repo for ~30 days.
        </p>
        <div className="sweep-confirm-actions">
          <button
            ref={cancelButtonRef}
            type="button"
            className="sweep-confirm-cancel"
            onClick={onCancel}
            data-testid="sweep-cancel"
          >
            Cancel
          </button>
          <button
            type="button"
            className="sweep-confirm-go"
            onClick={onConfirm}
            data-testid="sweep-confirm-go"
          >
            Sweep
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Cross-project worktree sweep trigger.
 *
 * Renders an icon button that lives inside the TopBar's metric-group
 * alongside the other global actions (OSS view, schedules, settings).
 * The confirmation dialog is co-located so the trigger and its dialog
 * stay in one component. While the server is working, the button is
 * disabled; the reconnect snapshot carries sweepRunning so a page
 * refresh restores the disabled state.
 */
export function SweepButton({ send, projectCount }: Props) {
  const { sweepRunning, setSweepRunning } = useKookrStore(useShallow((state) => ({ sweepRunning: state.sweepRunning, setSweepRunning: state.setSweepRunning })));
  const [confirming, setConfirming] = useState(false);

  const disabled = sweepRunning || projectCount === 0;
  const title = sweepRunning
    ? 'Sweep in progress…'
    : projectCount === 0
      ? 'Sweep merged worktrees (no known projects)'
      : `Sweep merged and squash-merged worktrees across ${projectCount} project(s)`;

  function triggerSweep() {
    // A request that never left gets no progress and no report: don't show a
    // sweep as running (and the button as disabled) for it.
    if (send({ type: 'workspace:sweep' }) !== false) setSweepRunning(true);
    setConfirming(false);
  }

  return (
    <>
      <button
        type="button"
        className="btn-icon"
        data-testid="sweep-button"
        onClick={() => setConfirming(true)}
        disabled={disabled}
        title={title}
        aria-label={title}
      >
        {/* Feather "wind" — semantically suggests a sweeping motion */}
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M9.59 4.59A2 2 0 1 1 11 8H2" />
          <path d="M12.59 19.41A2 2 0 1 0 14 16H2" />
          <path d="M17.73 7.73A2.5 2.5 0 1 1 19.5 12H2" />
        </svg>
      </button>

      {confirming && (
        <SweepConfirmDialog
          projectCount={projectCount}
          onCancel={() => setConfirming(false)}
          onConfirm={triggerSweep}
        />
      )}
    </>
  );
}
