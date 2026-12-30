import React, { useId, useRef, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import {
  DEFAULT_BACKGROUND_INERT_SELECTOR,
  useBackgroundInert,
  useDialogFocus,
  type InertTarget,
} from '../../hooks/useDialogFocus.js';
import { useEscapeToClose } from '../../hooks/useEscapeToClose.js';
import { Button } from './Button.js';

export interface DialogProps {
  open?: boolean;
  title: React.ReactNode;
  description?: React.ReactNode;
  onClose: () => void;
  footer?: React.ReactNode;
  /** Highlights the sticky footer border when unsaved edits exist. */
  dirty?: boolean;
  size?: 'md' | 'lg';
  className?: string;
  initialFocusRef?: RefObject<HTMLElement | null>;
  closeOnBackdropClick?: boolean;
  closeLabel?: string;
  /** Element or selector marked `inert` while open; pass `null` to opt out. */
  inertTarget?: InertTarget;
  children: React.ReactNode;
  'data-testid'?: string;
}

interface DialogContentProps extends Omit<DialogProps, 'open'> {}

function DialogContent({
  title,
  description,
  onClose,
  footer,
  dirty = false,
  size = 'md',
  className,
  initialFocusRef,
  closeOnBackdropClick = true,
  closeLabel = 'Close',
  inertTarget = DEFAULT_BACKGROUND_INERT_SELECTOR,
  children,
  'data-testid': testId,
}: DialogContentProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  useEscapeToClose(onClose);
  useDialogFocus({ dialogRef, initialFocusRef });
  useBackgroundInert(inertTarget, true, dialogRef);

  const dialogClasses = ['ui-dialog', size === 'lg' ? 'ui-dialog--lg' : undefined, className]
    .filter(Boolean)
    .join(' ');
  const footerClasses = ['ui-dialog-footer', dirty ? 'ui-dialog-footer--dirty' : undefined]
    .filter(Boolean)
    .join(' ');

  return createPortal(
    <div
      className="ui-dialog-overlay"
      onMouseDown={(event) => {
        if (closeOnBackdropClick && event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description !== undefined ? descriptionId : undefined}
        tabIndex={-1}
        className={dialogClasses}
        data-testid={testId}
      >
        <div className="ui-dialog-header">
          <div className="ui-dialog-heading">
            <h2 id={titleId} className="ui-dialog-title">
              {title}
            </h2>
            {description !== undefined && (
              <p id={descriptionId} className="ui-dialog-description">
                {description}
              </p>
            )}
          </div>
          <Button
            variant="ghost"
            size="icon"
            iconLeft="close"
            aria-label={closeLabel}
            onClick={onClose}
          />
        </div>
        <div className="ui-dialog-body">{children}</div>
        {footer !== undefined && <div className={footerClasses}>{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

/**
 * Canonical modal dialog primitive (I-08).
 *
 * Reuses `useEscapeToClose` and `useDialogFocus` so nested modals unwind one
 * layer at a time, traps Tab focus inside the dialog, renders exactly one
 * close button in the header, and supports a sticky dirty-state footer.
 */
export function Dialog({ open = true, ...rest }: DialogProps) {
  if (!open) return null;
  return <DialogContent {...rest} />;
}
