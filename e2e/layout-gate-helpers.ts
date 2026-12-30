/**
 * Shared layout, CLS, hit-target, and overlap audit helpers for the R2 UI
 * overhaul Playwright gate specs.
 *
 * Intentionally imports only Playwright types so `tsconfig.e2e.json` stays
 * decoupled from `src/frontend/`.
 */
import type { Page } from '@playwright/test';

export const VIEWPORTS = [
  { name: 'mobile', width: 390, height: 844 },
  { name: 'laptop', width: 1280, height: 720 },
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'wide', width: 1920, height: 1080 },
] as const;

export type ViewportSpec = (typeof VIEWPORTS)[number];

export interface BoxRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface InternalOverlap {
  a: string;
  b: string;
  area: number;
}

export interface OverflowXOffender {
  selector: string;
  right: number;
  scrollWidth: number;
  clientWidth: number;
}

export interface ScrollableOverflowXReport {
  scrollWidth: number;
  clientWidth: number;
  overflowPx: number;
  offenders: OverflowXOffender[];
}

export interface TinyHitTarget {
  label: string;
  width: number;
  height: number;
}

/**
 * Pure bounding-box overlap check with optional hairline rounding tolerance.
 * Returns `true` when the intersection exceeds `tol` px on both axes.
 */
export function rectsOverlap(a: BoxRect, b: BoxRect, tol = 1): boolean {
  return (
    a.left < b.right - tol
    && a.right > b.left + tol
    && a.top < b.bottom - tol
    && a.bottom > b.top + tol
  );
}

/**
 * Install a buffered Cumulative Layout Shift observer before `page.goto(...)`.
 * Excludes shifts triggered by recent user input.
 */
export async function installClsObserver(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const win = window as unknown as { __kookrCls?: number; __kookrClsInstalled?: boolean };
    if (win.__kookrClsInstalled) return;
    win.__kookrClsInstalled = true;
    win.__kookrCls = 0;
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const shift = entry as PerformanceEntry & { value?: number; hadRecentInput?: boolean };
          if (!shift.hadRecentInput && typeof shift.value === 'number') {
            win.__kookrCls = (win.__kookrCls ?? 0) + shift.value;
          }
        }
      });
      observer.observe({ type: 'layout-shift', buffered: true });
    } catch {
      // Layout Shift API unavailable in older browser builds.
    }
  });
}

/** Read the accumulated CLS value recorded by {@link installClsObserver}. */
export async function readCls(page: Page): Promise<number> {
  return page.evaluate(() => {
    const win = window as unknown as { __kookrCls?: number };
    return typeof win.__kookrCls === 'number' ? win.__kookrCls : 0;
  });
}

/**
 * Return pairwise bounding-box overlaps among visible interactive and labeled
 * leaf elements inside `rootSelector`.
 *
 * Ignores zero-area nodes, `1x1` screen-reader-only links such as
 * `skip-to-content`, and ancestor/descendant containment pairs.
 */
export async function findInternalOverlaps(
  page: Page,
  rootSelector: string,
  tol = 1,
): Promise<InternalOverlap[]> {
  return page.evaluate(({ selector, tolerance }) => {
    const root = document.querySelector(selector);
    if (!root) return [];

    const INTERACTIVE_SELECTOR = [
      'button',
      'a[href]',
      'input:not([type="hidden"])',
      'select',
      'textarea',
      '[role="button"]',
      '[role="link"]',
      '[role="tab"]',
      '[role="checkbox"]',
      '[role="switch"]',
    ].join(', ');

    function isHiddenOrSrOnly(el: Element): boolean {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        return true;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return true;
      // Ignore 1x1 visually hidden (sr-only) elements like skip-to-content.
      if (rect.width <= 1 && rect.height <= 1) return true;
      if (
        el.getAttribute('data-testid') === 'skip-to-content'
        && (rect.width <= 2 || rect.height <= 2 || rect.bottom <= 0 || rect.right <= 0)
      ) {
        return true;
      }
      return false;
    }

    function hasDirectText(el: Element): boolean {
      for (const child of el.childNodes) {
        if (child.nodeType === Node.TEXT_NODE && (child.textContent ?? '').trim().length > 0) {
          return true;
        }
      }
      return false;
    }

    function describe(el: Element): string {
      const testId = el.getAttribute('data-testid');
      const aria = el.getAttribute('aria-label');
      const tag = el.tagName.toLowerCase();
      const cls = typeof (el as HTMLElement).className === 'string'
        ? (el as HTMLElement).className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join('.')
        : '';
      const text = (aria || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 32);
      const idPart = testId ? `[data-testid="${testId}"]` : cls ? `.${cls}` : '';
      return text ? `${tag}${idPart}("${text}")` : `${tag}${idPart}`;
    }

    const candidates: Element[] = [];
    for (const el of root.querySelectorAll('*')) {
      if (el === root || isHiddenOrSrOnly(el)) continue;

      const isInteractive = el.matches(INTERACTIVE_SELECTOR);
      const interactiveAncestor: Element | null = el.parentElement
        ? el.parentElement.closest(INTERACTIVE_SELECTOR)
        : null;
      if (interactiveAncestor && root.contains(interactiveAncestor) && interactiveAncestor !== root) {
        // Check the interactive control box once rather than duplicating overlaps for inner spans/SVGs.
        continue;
      }

      if (isInteractive) {
        candidates.push(el);
        continue;
      }

      // Skip hidden ancestors or elements inside a hidden container.
      const isMediaLeaf = el.tagName === 'IMG' || (el.tagName.toLowerCase() === 'svg' && !el.parentElement?.closest('svg'));
      if (isMediaLeaf || hasDirectText(el)) {
        candidates.push(el);
      }
    }

    const boxes = candidates.map((el) => {
      const rect = el.getBoundingClientRect();
      return {
        el,
        label: describe(el),
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
      };
    });

    const overlaps: Array<{ a: string; b: string; area: number }> = [];
    for (let i = 0; i < boxes.length; i += 1) {
      const first = boxes[i];
      for (let j = i + 1; j < boxes.length; j += 1) {
        const second = boxes[j];
        if (first.el.contains(second.el) || second.el.contains(first.el)) continue;

        const overlapW = Math.min(first.right, second.right) - Math.max(first.left, second.left);
        const overlapH = Math.min(first.bottom, second.bottom) - Math.max(first.top, second.top);
        if (overlapW > tolerance && overlapH > tolerance) {
          overlaps.push({
            a: first.label,
            b: second.label,
            area: Math.round(overlapW * overlapH * 100) / 100,
          });
        }
      }
    }
    return overlaps;
  }, { selector: rootSelector, tolerance: tol });
}

/**
 * Inspect document-level horizontal overflow and collect up to 12 visible
 * elements that extend past the right edge of the viewport without being
 * clipped by an `overflow-x: auto|scroll|hidden|clip` ancestor.
 */
export async function findScrollableOverflowX(page: Page): Promise<ScrollableOverflowXReport> {
  return page.evaluate(() => {
    const doc = document.documentElement;
    const clientWidth = doc.clientWidth;
    const scrollWidth = doc.scrollWidth;
    const overflowPx = Math.max(0, scrollWidth - clientWidth);
    const offenders: Array<{
      selector: string;
      right: number;
      scrollWidth: number;
      clientWidth: number;
    }> = [];

    function isClippedHorizontally(el: Element): boolean {
      let current = el.parentElement;
      while (current && current !== document.body && current !== document.documentElement) {
        const ox = window.getComputedStyle(current).overflowX;
        if (ox === 'hidden' || ox === 'clip' || ox === 'auto' || ox === 'scroll') {
          return true;
        }
        current = current.parentElement;
      }
      return false;
    }

    function describe(el: Element): string {
      const testId = el.getAttribute('data-testid');
      const tag = el.tagName.toLowerCase();
      if (testId) return `${tag}[data-testid="${testId}"]`;
      const cls = typeof (el as HTMLElement).className === 'string'
        ? (el as HTMLElement).className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join('.')
        : '';
      return cls ? `${tag}.${cls}` : tag;
    }

    for (const el of document.querySelectorAll('*')) {
      if (offenders.length >= 12) break;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (rect.right > clientWidth + 1 && !isClippedHorizontally(el)) {
        offenders.push({
          selector: describe(el),
          right: Math.round(rect.right),
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
        });
      }
    }

    return { scrollWidth, clientWidth, overflowPx, offenders };
  });
}

/**
 * List visible interactive targets whose rendered width or height is strictly
 * below `minPx`.
 */
export async function findTinyHitTargets(
  page: Page,
  minPx: number,
  excludeSrOnly = true,
): Promise<TinyHitTarget[]> {
  return page.evaluate(({ minimum, skipSrOnly }) => {
    const selector = [
      'button',
      'a[href]',
      'input:not([type="hidden"])',
      'select',
      'textarea',
      '[role="button"]',
      '[role="link"]',
      '[role="tab"]',
      '[role="checkbox"]',
      '[role="switch"]',
    ].join(', ');

    const offenders: Array<{ label: string; width: number; height: number }> = [];
    for (const el of document.querySelectorAll(selector)) {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (skipSrOnly && rect.width <= 1 && rect.height <= 1) continue;
      if (
        skipSrOnly
        && (el.classList.contains('skip-link') || el.getAttribute('data-testid') === 'skip-to-content')
        && (rect.width <= 2 || rect.height <= 2 || rect.bottom <= 0 || rect.right <= 0)
      ) {
        continue;
      }
      if (rect.width < minimum || rect.height < minimum) {
        offenders.push({
          label: (el.getAttribute('data-testid') || el.getAttribute('aria-label') || el.textContent || el.tagName)
            .trim()
            .replace(/\s+/g, ' ')
            .slice(0, 48),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        });
      }
    }
    return offenders;
  }, { minimum: minPx, skipSrOnly: excludeSrOnly });
}

/**
 * Count visible interactive targets smaller than `minPx` on either axis.
 */
export async function countTinyHitTargets(
  page: Page,
  minPx: number,
  excludeSrOnly = true,
): Promise<number> {
  const targets = await findTinyHitTargets(page, minPx, excludeSrOnly);
  return targets.length;
}
