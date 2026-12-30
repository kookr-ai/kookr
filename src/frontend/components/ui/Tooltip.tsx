import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { supportsHoverTooltip } from '../Tooltip.js';

export type TooltipPlacement = 'top' | 'bottom' | 'left' | 'right';

export interface TooltipBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface TooltipPosition {
  left: number;
  top: number;
}

const DEFAULT_GAP = 8;
const DEFAULT_MARGIN = 8;

/**
 * Pure geometry helper that places a tooltip beside its trigger and clamps it
 * inside the intersection of the viewport and the `<main>` container (when
 * present) so hover hints never spill across TopBar controls or off-screen.
 */
export function clampTooltipPosition(
  trigger: DOMRect | TooltipBounds,
  tooltipSize: { width: number; height: number },
  bounds: TooltipBounds,
  placement: TooltipPlacement = 'top',
  gap = DEFAULT_GAP,
  margin = DEFAULT_MARGIN,
): TooltipPosition {
  const triggerCenterX = trigger.left + (trigger.right - trigger.left) / 2;
  const triggerCenterY = trigger.top + (trigger.bottom - trigger.top) / 2;

  let left = triggerCenterX - tooltipSize.width / 2;
  let top = trigger.top - tooltipSize.height - gap;

  if (placement === 'bottom') {
    top = trigger.bottom + gap;
  } else if (placement === 'left') {
    left = trigger.left - tooltipSize.width - gap;
    top = triggerCenterY - tooltipSize.height / 2;
  } else if (placement === 'right') {
    left = trigger.right + gap;
    top = triggerCenterY - tooltipSize.height / 2;
  }

  // Flip vertically when the preferred vertical side overflows the boundary.
  if (placement === 'top' && top < bounds.top + margin && trigger.bottom + gap + tooltipSize.height <= bounds.bottom - margin) {
    top = trigger.bottom + gap;
  } else if (placement === 'bottom' && top + tooltipSize.height > bounds.bottom - margin && trigger.top - gap - tooltipSize.height >= bounds.top + margin) {
    top = trigger.top - tooltipSize.height - gap;
  }

  const minLeft = bounds.left + margin;
  const maxLeft = Math.max(minLeft, bounds.right - margin - tooltipSize.width);
  const minTop = bounds.top + margin;
  const maxTop = Math.max(minTop, bounds.bottom - margin - tooltipSize.height);

  return {
    left: Math.min(Math.max(left, minLeft), maxLeft),
    top: Math.min(Math.max(top, minTop), maxTop),
  };
}

function getBoundaryRect(triggerEl: HTMLElement): TooltipBounds {
  const viewport: TooltipBounds = {
    left: 0,
    top: 0,
    right: window.innerWidth,
    bottom: window.innerHeight,
  };
  const mainEl = triggerEl.closest('main') ?? document.querySelector('main');
  if (!mainEl || !(mainEl instanceof HTMLElement)) return viewport;
  const rect = mainEl.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return viewport;
  return {
    left: Math.max(viewport.left, rect.left),
    top: Math.max(viewport.top, rect.top),
    right: Math.min(viewport.right, rect.right),
    bottom: Math.min(viewport.bottom, rect.bottom),
  };
}

export interface TooltipProps {
  content: React.ReactNode;
  placement?: TooltipPlacement;
  /** Delay before showing on hover, preventing flicker across dense toolbars. */
  delayMs?: number;
  id?: string;
  className?: string;
  children: React.ReactNode;
}

/**
 * Boundary-aware tooltip primitive (I-08 / I-01).
 *
 * Clamps its fixed-position surface inside `<main>` and the viewport, waits
 * briefly on pointer hover, and dismisses immediately on `Escape`, blur, or
 * pointer leave.
 */
export function Tooltip({
  content,
  placement = 'top',
  delayMs = 180,
  id,
  className,
  children,
}: TooltipProps) {
  const generatedId = useId();
  const tooltipId = id ?? generatedId;
  const triggerRef = useRef<HTMLSpanElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | null>(null);
  const suppressFocusUntilRef = useRef<number>(0);
  const [visible, setVisible] = useState(false);
  const [position, setPosition] = useState<TooltipPosition>({ left: -9999, top: -9999 });

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const hide = useCallback(() => {
    clearTimer();
    setVisible(false);
  }, [clearTimer]);

  const showWithDelay = useCallback(() => {
    clearTimer();
    if (delayMs <= 0) {
      setVisible(true);
      return;
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setVisible(true);
    }, delayMs);
  }, [clearTimer, delayMs]);

  useEffect(() => clearTimer, [clearTimer]);

  useEffect(() => {
    if (!visible) return;
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.stopPropagation();
        hide();
      }
    }
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [visible, hide]);

  useLayoutEffect(() => {
    if (!visible || !triggerRef.current || !tooltipRef.current) return;
    const triggerRect = triggerRef.current.getBoundingClientRect();
    const tooltipRect = tooltipRef.current.getBoundingClientRect();
    const bounds = getBoundaryRect(triggerRef.current);
    setPosition(clampTooltipPosition(triggerRect, tooltipRect, bounds, placement));
  }, [visible, placement, content]);

  return (
    <>
      <span
        ref={triggerRef}
        className="ui-tooltip-trigger"
        aria-describedby={visible ? tooltipId : undefined}
        onPointerDown={(event) => {
          suppressFocusUntilRef.current =
            event.pointerType === 'touch' || event.pointerType === 'pen'
              ? Date.now() + 500
              : 0;
        }}
        onMouseEnter={() => {
          if (!supportsHoverTooltip()) return;
          showWithDelay();
        }}
        onMouseLeave={hide}
        onPointerLeave={hide}
        onFocus={() => {
          if (suppressFocusUntilRef.current > Date.now()) {
            suppressFocusUntilRef.current = 0;
            return;
          }
          suppressFocusUntilRef.current = 0;
          setVisible(true);
        }}
        onBlur={() => {
          suppressFocusUntilRef.current = 0;
          hide();
        }}
        onKeyDown={() => {
          suppressFocusUntilRef.current = 0;
        }}
      >
        {children}
      </span>
      {visible &&
        createPortal(
          <div
            ref={tooltipRef}
            id={tooltipId}
            role="tooltip"
            className={['ui-tooltip', className].filter(Boolean).join(' ')}
            style={{ left: `${position.left}px`, top: `${position.top}px` }}
          >
            {content}
          </div>,
          document.body,
        )}
    </>
  );
}
