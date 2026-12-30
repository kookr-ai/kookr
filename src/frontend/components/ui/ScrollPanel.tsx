import React, { forwardRef } from 'react';

type ScrollPanelElement = 'div' | 'nav' | 'section' | 'aside';

export interface ScrollPanelProps extends React.HTMLAttributes<HTMLElement> {
  /** Landmark or container element rendered as the flex scroll-clipping shell. */
  as?: ScrollPanelElement;
  'data-testid'?: string;
}

export interface ScrollPanelBodyProps extends React.HTMLAttributes<HTMLDivElement> {
  'data-testid'?: string;
}

export interface ScrollPanelFootProps extends React.HTMLAttributes<HTMLDivElement> {
  'data-testid'?: string;
}

function joinClasses(base: string, extra?: string): string {
  return extra ? `${base} ${extra}` : base;
}

/**
 * Reusable scroll-clipping shell primitive (I-07).
 *
 * Pair with `ScrollPanelBody` and `ScrollPanelFoot` so long lists scroll inside
 * a bounded flex child (`min-height: 0; overflow-y: auto`) instead of bleeding
 * behind sticky footers with negative margins.
 */
export const ScrollPanel = forwardRef<HTMLElement, ScrollPanelProps>(function ScrollPanel(
  { as = 'div', className, children, ...rest },
  ref,
) {
  const Tag = as;
  return (
    <Tag
      ref={ref as React.Ref<never>}
      className={joinClasses('scroll-pane-shell', className)}
      {...rest}
    >
      {children}
    </Tag>
  );
});

/** Independently scrolling body region inside a `ScrollPanel`. */
export const ScrollPanelBody = forwardRef<HTMLDivElement, ScrollPanelBodyProps>(function ScrollPanelBody(
  { className, children, ...rest },
  ref,
) {
  return (
    <div
      ref={ref}
      className={joinClasses('scroll-pane-body', className)}
      {...rest}
    >
      {children}
    </div>
  );
});

/** Opaque, non-shrinking footer region pinned cleanly below `ScrollPanelBody`. */
export const ScrollPanelFoot = forwardRef<HTMLDivElement, ScrollPanelFootProps>(function ScrollPanelFoot(
  { className, children, ...rest },
  ref,
) {
  return (
    <div
      ref={ref}
      className={joinClasses('scroll-pane-foot', className)}
      {...rest}
    >
      {children}
    </div>
  );
});
