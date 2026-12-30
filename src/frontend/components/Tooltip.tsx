import React, { useState, useRef, useCallback, useEffect, useLayoutEffect, useId } from 'react';
import { createPortal } from 'react-dom';

type TooltipChildProps = React.HTMLAttributes<HTMLElement>;

interface TooltipProps {
  text: string | undefined;
  children: React.ReactElement<TooltipChildProps>;
}

interface RectLike {
  top: number;
  left: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface TooltipPosition {
  top: number;
  left: number;
  maxWidth: number;
}

const MAX_TOOLTIP_CHARS = 600;
const HOVER_DELAY_MS = 450;
const SAFE_INSET_PX = 8;

function compactTooltipText(text: string): string {
  if (text.length <= MAX_TOOLTIP_CHARS) return text;
  return `${text.slice(0, MAX_TOOLTIP_CHARS).trimEnd()}...`;
}

/**
 * Clamp a rendered tooltip box inside the intersection of `<main>` (when
 * present and laid out) and the viewport, inset by {@link SAFE_INSET_PX}.
 * Flips below the trigger when placing above would clip the top boundary
 * (e.g. TopBar controls) and shifts left when placing right would overflow.
 */
export function computeClampedTooltipPosition(
  triggerRect: RectLike,
  tipSize: { width: number; height: number },
  mainRect: RectLike | null,
  viewport: { width: number; height: number },
  margin: number = SAFE_INSET_PX,
): TooltipPosition {
  const vw = viewport.width;
  const vh = viewport.height;
  const hasMain = mainRect !== null && mainRect.width > 0 && mainRect.height > 0;

  const boundsLeft = hasMain ? Math.max(0, mainRect.left) : 0;
  const boundsTop = hasMain ? Math.max(0, mainRect.top) : 0;
  const boundsRight = hasMain ? Math.min(vw, mainRect.right) : vw;
  const boundsBottom = hasMain ? Math.min(vh, mainRect.bottom) : vh;

  const minLeft = boundsLeft + margin;
  const maxRight = boundsRight - margin;
  const minTop = boundsTop + margin;
  const maxBottom = boundsBottom - margin;

  const availW = Math.max(0, maxRight - minLeft);
  const availH = Math.max(0, maxBottom - minTop);
  const tipW = Math.min(Math.max(0, tipSize.width), availW > 0 ? availW : Math.max(0, tipSize.width));
  const tipH = Math.min(Math.max(0, tipSize.height), availH > 0 ? availH : Math.max(0, tipSize.height));

  // Vertical: prefer above; flip below when above would clip the top edge / TopBar.
  const aboveTop = triggerRect.top - margin - tipH;
  const belowTop = triggerRect.bottom + margin;
  let top: number;
  if (aboveTop >= minTop) {
    top = aboveTop;
  } else if (belowTop + tipH <= maxBottom) {
    top = belowTop;
  } else {
    const spaceAbove = triggerRect.top - minTop;
    const spaceBelow = maxBottom - triggerRect.bottom;
    top = spaceBelow >= spaceAbove ? belowTop : aboveTop;
  }
  const maxTopPos = Math.max(minTop, maxBottom - tipH);
  top = Math.min(Math.max(top, minTop), maxTopPos);

  // Horizontal: prefer right of trigger; shift left if the right edge overflows.
  const rightSideLeft = triggerRect.right + margin;
  const leftSideLeft = triggerRect.left - margin - tipW;
  let left: number;
  if (rightSideLeft + tipW <= maxRight) {
    left = rightSideLeft;
  } else if (leftSideLeft >= minLeft) {
    left = leftSideLeft;
  } else {
    left = maxRight - tipW;
  }
  const maxLeftPos = Math.max(minLeft, maxRight - tipW);
  left = Math.min(Math.max(left, minLeft), maxLeftPos);

  return {
    top: Math.round(top),
    left: Math.round(left),
    maxWidth: Math.max(120, Math.floor(availW)),
  };
}

function measureMainRect(): RectLike | null {
  const main = document.querySelector<HTMLElement>('#main-content, main');
  if (!main) return null;
  return main.getBoundingClientRect();
}

export function Tooltip({ text, children }: TooltipProps) {
  const [visible, setVisible] = useState(false);
  const [pos, setPos] = useState<TooltipPosition>({ top: 0, left: 0, maxWidth: 360 });
  const timerRef = useRef<ReturnType<typeof setTimeout>>(null);
  const hoveredRef = useRef(false);
  const focusedRef = useRef(false);
  const triggerRectRef = useRef<RectLike | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const tooltipId = useId();
  const displayText = text ? compactTooltipText(text) : undefined;
  const childProps = children.props;
  const describedBy = [childProps['aria-describedby'], displayText ? tooltipId : undefined]
    .filter(Boolean)
    .join(' ') || undefined;

  const updatePosition = useCallback(() => {
    const triggerRect = triggerRectRef.current;
    if (!triggerRect) return;
    const tipEl = tooltipRef.current;
    const tipRect = tipEl?.getBoundingClientRect();
    const tipSize = {
      width: tipRect?.width ?? 0,
      height: tipRect?.height ?? 0,
    };
    const next = computeClampedTooltipPosition(
      triggerRect,
      tipSize,
      measureMainRect(),
      { width: window.innerWidth, height: window.innerHeight },
      SAFE_INSET_PX,
    );
    setPos((prev) => (
      prev.top === next.top && prev.left === next.left && prev.maxWidth === next.maxWidth
        ? prev
        : next
    ));
  }, []);

  const show = useCallback((e: React.SyntheticEvent<HTMLElement>) => {
    if (!text) return;
    if (timerRef.current) clearTimeout(timerRef.current);
    triggerRectRef.current = e.currentTarget.getBoundingClientRect();
    setPos(computeClampedTooltipPosition(
      triggerRectRef.current,
      { width: 0, height: 0 },
      measureMainRect(),
      { width: window.innerWidth, height: window.innerHeight },
      SAFE_INSET_PX,
    ));
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setVisible(true);
    }, HOVER_DELAY_MS);
  }, [text]);

  const hide = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
    setVisible(false);
  }, []);

  // Re-measure after the portal renders so clamping uses real width and height.
  useLayoutEffect(() => {
    if (!visible) return;
    updatePosition();
    const tipEl = tooltipRef.current;
    if (!tipEl || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => updatePosition());
    observer.observe(tipEl);
    return () => observer.disconnect();
  }, [visible, displayText, updatePosition]);

  // Global dismissal while visible: Escape (capture phase), scroll, window blur, resize.
  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') hide();
    };
    const onScroll = () => hide();
    const onWindowBlur = () => hide();
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('resize', updatePosition);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('resize', updatePosition);
    };
  }, [visible, hide, updatePosition]);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  return (
    <>
      {React.cloneElement(children, {
        'aria-describedby': describedBy,
        onMouseEnter: (event: React.MouseEvent<HTMLElement>) => {
          childProps.onMouseEnter?.(event);
          hoveredRef.current = true;
          show(event);
        },
        onMouseLeave: (event: React.MouseEvent<HTMLElement>) => {
          childProps.onMouseLeave?.(event);
          hoveredRef.current = false;
          if (!focusedRef.current) hide();
        },
        onPointerLeave: (event: React.PointerEvent<HTMLElement>) => {
          childProps.onPointerLeave?.(event);
          hoveredRef.current = false;
          if (!focusedRef.current) hide();
        },
        onFocus: (event: React.FocusEvent<HTMLElement>) => {
          childProps.onFocus?.(event);
          focusedRef.current = true;
          show(event);
        },
        onBlur: (event: React.FocusEvent<HTMLElement>) => {
          childProps.onBlur?.(event);
          focusedRef.current = false;
          if (!hoveredRef.current) hide();
        },
        onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
          childProps.onKeyDown?.(event);
          if (event.key === 'Escape') hide();
        },
      })}
      {displayText && visible && createPortal(
        <div
          ref={tooltipRef}
          id={tooltipId}
          role="tooltip"
          className="tooltip-portal visible"
          style={{
            top: pos.top,
            left: pos.left,
            maxWidth: pos.maxWidth,
          }}
        >
          {displayText}
        </div>,
        document.body,
      )}
    </>
  );
}
