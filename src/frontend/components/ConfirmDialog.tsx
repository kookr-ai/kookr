import React, { useEffect, useId, useRef } from 'react';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { useEscapeToClose } from '../hooks/useEscapeToClose.js';
import { ModalPortal } from './ModalPortal.js';

interface Props {
  title: string;
  message: string;
  confirmLabel: string;
  confirmClass?: string;
  /**
   * When true, the confirm button is disabled and the Enter-confirms shortcut is
   * suppressed — used when a preview has determined the action is ineligible
   * (e.g. a task that can't be migrated to the selected target).
   */
  confirmDisabled?: boolean;
  onConfirm: () => void;
  onClose: () => void;
  /** Optional content rendered between the message and the action buttons. */
  children?: React.ReactNode;
  /**
   * Optional content rendered between the message and the action row. Used by
   * the complete path to embed task-completion-feedback thumbs UI inside the
   * existing confirm dialog (RFC v4 §2.1).
   */
  footer?: React.ReactNode;
  /**
   * When true, the global Enter-confirms shortcut is disabled. The footer is
   * responsible for handling Enter inside any of its inputs (textareas etc.).
   * Set this whenever the footer contains user-text inputs so a newline
   * keystroke doesn't accidentally submit the dialog.
   */
  suppressEnterToConfirm?: boolean;
}

function isNativeEnterTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest('button, a[href], input, select, textarea, [contenteditable="true"]'));
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  confirmClass,
  confirmDisabled,
  onConfirm,
  onClose,
  children,
  footer,
  suppressEnterToConfirm,
}: Props) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  useEscapeToClose(onClose);
  useDialogFocus({ dialogRef, initialFocusRef: cancelButtonRef });

  useEffect(() => {
    if (suppressEnterToConfirm || confirmDisabled) return;
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Enter' && !isNativeEnterTarget(e.target)) {
        e.preventDefault();
        e.stopPropagation();
        onConfirm();
      }
    }
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [onConfirm, suppressEnterToConfirm, confirmDisabled]);

  // Overlay click must both close the dialog and stop bubbling. When the
  // dialog is rendered as a descendant of a clickable element (e.g. a section
  // header that toggles its collapse state), unguarded bubbling would both
  // close the dialog AND re-trigger the ancestor handler.
  const handleOverlayClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    onClose();
  };

  return (
    <ModalPortal>
      <div className="dialog-overlay" onClick={handleOverlayClick}>
        <div
          ref={dialogRef}
          className="confirm-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="confirm-dialog-title" id={titleId}>{title}</div>
          <div className="confirm-dialog-message">{message}</div>
          {children && <div className="confirm-dialog-extra">{children}</div>}
          {footer && <div className="confirm-dialog-footer">{footer}</div>}
          <div className="confirm-dialog-actions">
            <button ref={cancelButtonRef} className="btn-secondary" onClick={onClose}>Cancel</button>
            <button
              className={confirmClass ?? 'btn-primary'}
              onClick={onConfirm}
              disabled={confirmDisabled}
            >
              {confirmLabel}
            </button>
          </div>
          <div className="confirm-dialog-hint">
            <kbd>Esc</kbd> cancel
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
