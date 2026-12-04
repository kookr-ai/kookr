import type React from 'react';
import { createPortal } from 'react-dom';

export type ModalPortalKind = 'dialog' | 'popover';

/**
 * Renders fixed overlays and popovers directly under `document.body` so they
 * escape ancestor CSS stacking contexts (such as sticky section headers with
 * `z-index: 1`) and `transform` containing blocks (such as centered banners).
 * Falls back to inline rendering when `document.body` is unavailable.
 */
export function ModalPortal({
  children,
  kind = 'dialog',
}: {
  children: React.ReactNode;
  kind?: ModalPortalKind;
}) {
  if (typeof document === 'undefined' || !document.body) {
    return <>{children}</>;
  }
  return createPortal(
    <div data-kookr-modal-portal={kind} style={{ display: 'contents' }}>
      {children}
    </div>,
    document.body,
  );
}
