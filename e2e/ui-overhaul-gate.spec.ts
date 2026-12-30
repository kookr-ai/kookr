/**
 * Wave-1 UI/UX Overhaul anti-drift gate (I-08).
 *
 * Checks structural accessibility (axe-core), horizontal overflow, CLS,
 * minimum interactive target sizes on migrated Wave-1 chrome, bounding-box
 * overlap invariants (Hermes / footer / TopBar / Send), and core keyboard
 * chords across the four canonical breakpoints:
 *   390x844 (mobile), 1280x720 (laptop), 1440x900 (desktop), 1920x1080 (wide).
 */
import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import { resetServer } from './reset-server.js';
import { test, expect } from './fixtures.js';

const VIEWPORTS = [
  { name: 'mobile', width: 390, height: 844 },
  { name: 'laptop', width: 1280, height: 720 },
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'wide', width: 1920, height: 1080 },
] as const;

interface Rect {
  label: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function rectsOverlap(a: Rect, b: Rect): boolean {
  // Ignore hairline contact (<= 1px rounding tolerance).
  return (
    a.left < b.right - 1
    && a.right > b.left + 1
    && a.top < b.bottom - 1
    && a.bottom > b.top + 1
  );
}

async function firstVisibleRect(page: Page, label: string, selectors: string[]): Promise<Rect | null> {
  for (const selector of selectors) {
    const locator: Locator = page.locator(selector).first();
    if (!(await locator.isVisible().catch(() => false))) continue;
    const box = await locator.boundingBox();
    if (!box || box.width <= 0 || box.height <= 0) continue;
    return {
      label,
      left: box.x,
      top: box.y,
      right: box.x + box.width,
      bottom: box.y + box.height,
    };
  }
  return null;
}

async function installClsObserver(page: Page) {
  await page.addInitScript(() => {
    (window as unknown as { __kookrCls: number }).__kookrCls = 0;
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const shift = entry as PerformanceEntry & { value?: number; hadRecentInput?: boolean };
          if (!shift.hadRecentInput && typeof shift.value === 'number') {
            (window as unknown as { __kookrCls: number }).__kookrCls += shift.value;
          }
        }
      });
      observer.observe({ type: 'layout-shift', buffered: true });
    } catch {
      // Layout Shift API unavailable in older browsers.
    }
  });
}

test.describe('UI overhaul gate (I-08)', () => {
  test.beforeEach(async ({ request }) => {
    await resetServer(request);
  });

  for (const vp of VIEWPORTS) {
    test(`${vp.name} (${vp.width}x${vp.height}): axe, overflow, CLS, target floor, and zero overlaps`, async ({ page }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await installClsObserver(page);
      await page.goto('/');
      await expect(page.locator('.logo')).toHaveText('KOOKR');
      await expect(page.locator('.health-dot-connected')).toBeVisible();

      // 1. Structural axe-core scan (0 serious/critical).
      // Legacy contrast debt is tracked in design-tokens.test.ts (#3561).
      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa'])
        .disableRules(['color-contrast'])
        .analyze();
      const blocking = results.violations
        .filter((v) => v.impact === 'serious' || v.impact === 'critical')
        .map((v) => ({
          id: v.id,
          impact: v.impact,
          help: v.help,
          nodes: v.nodes.map((n) => n.target.join(' ')),
        }));
      expect(blocking, `${vp.name} serious/critical axe violations`).toEqual([]);

      // 2. Zero horizontal overflow.
      const overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(overflow.scrollWidth, `${vp.name} horizontal overflow`).toBeLessThanOrEqual(overflow.clientWidth);

      // 3. Cumulative Layout Shift <= 0.01.
      const cls = await page.evaluate(() => (window as unknown as { __kookrCls?: number }).__kookrCls ?? 0);
      expect(cls, `${vp.name} CLS`).toBeLessThanOrEqual(0.01);

      // 4. Zero buttons < 28px on migrated Wave-1 chrome.
      const smallButtons = await page.evaluate(() => {
        const scopes = [
          '[data-ui="v2"] button',
          '.ui-btn',
          '.ui-switch',
          '[data-testid="topbar"] button',
          '[data-testid="primary-rail"] button',
          '[data-testid="footer-status-bar"] button',
          '[data-testid="finished-view"] button',
        ];
        const offenders: Array<{ text: string; width: number; height: number }> = [];
        const seen = new Set<Element>();
        for (const selector of scopes) {
          for (const el of document.querySelectorAll(selector)) {
            if (seen.has(el)) continue;
            seen.add(el);
            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden') continue;
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) continue;
            if (rect.width < 28 || rect.height < 28) {
              offenders.push({
                text: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 40),
                width: Math.round(rect.width),
                height: Math.round(rect.height),
              });
            }
          }
        }
        return offenders;
      });
      expect(smallButtons, `${vp.name} migrated buttons smaller than 28px`).toEqual([]);

      // 5. Zero bounding-box overlaps among Hermes, footer, TopBar, and Send.
      const rects = (await Promise.all([
        firstVisibleRect(page, 'hermes', [
          '[data-testid="hermes-pill"]',
          '[data-testid="hermes-fleet-pill"]',
          '.hermes-fleet-pill',
          '.observed-lane-pill',
        ]),
        firstVisibleRect(page, 'footer', [
          '[data-testid="footer-status-bar"]',
          'footer',
          '.status-bar',
        ]),
        firstVisibleRect(page, 'topbar', [
          '[data-testid="topbar"]',
          'header.topbar',
          '.topbar',
        ]),
        firstVisibleRect(page, 'send', [
          '[data-testid="send-button"]',
          'button:has-text("Send")',
        ]),
      ])).filter((r): r is Rect => r !== null);

      const overlaps: string[] = [];
      for (let i = 0; i < rects.length; i += 1) {
        for (let j = i + 1; j < rects.length; j += 1) {
          // The docked Hermes pill intentionally sits inside the footer bar.
          const isDockedHermesInFooter =
            (rects[i].label === 'hermes' && rects[j].label === 'footer')
            || (rects[i].label === 'footer' && rects[j].label === 'hermes');
          if (isDockedHermesInFooter) continue;
          if (rectsOverlap(rects[i], rects[j])) {
            overlaps.push(`${rects[i].label} overlaps ${rects[j].label}`);
          }
        }
      }
      expect(overlaps, `${vp.name} chrome overlaps`).toEqual([]);
    });
  }

  test('keyboard chord smoke test: Ctrl+K palette and Alt+T focus toggle', async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await expect(page.locator('.logo')).toHaveText('KOOKR');
    await expect(page.locator('.health-dot-connected')).toBeVisible();

    // Ctrl+K opens command palette; Escape closes it.
    await page.keyboard.press('Control+k');
    const paletteInput = page.getByTestId('command-palette-input');
    await expect(paletteInput).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(paletteInput).toBeHidden();

    // Seed and open a task, then toggle Terminal Focus with Alt+T.
    const response = await request.post('/api/tasks', {
      data: { prompt: 'Smoke test Alt+T focus toggle', cwd: '/test/project' },
    });
    expect(response.status()).toBe(201);
    await expect(page.getByTestId('task-counts')).toContainText('1 task');
    const row = page.locator('.healthy-row, .finding-card').first();
    if (await row.isVisible().catch(() => false)) {
      await row.click();
    }

    const detailPanel = page.locator('.detail-panel').first();
    await expect(detailPanel).toBeVisible();
    const hadFocusBefore = await detailPanel.evaluate((el) => el.classList.contains('terminal-focus'));
    await page.keyboard.press('Alt+t');
    await expect
      .poll(async () => detailPanel.evaluate((el) => el.classList.contains('terminal-focus')))
      .toBe(!hadFocusBefore);
    await page.keyboard.press('Alt+t');
    await expect
      .poll(async () => detailPanel.evaluate((el) => el.classList.contains('terminal-focus')))
      .toBe(hadFocusBefore);
  });

  test('Wave 2 routes: Inbox (g h), Unverified (g v), PR Queue (g r), Launch Drawer (Alt+L), System Audit Log (g d)', async ({ page, request }) => {
    const screenshotDir = process.env.KOOKR_WAVE2_SHOTS;
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await expect(page.locator('.logo')).toHaveText('KOOKR');
    await expect(page.locator('.health-dot-connected')).toBeVisible();

    const response = await request.post('/api/tasks', {
      data: { prompt: 'Wave 2 visual verification task', cwd: '/test/project' },
    });
    expect(response.status()).toBe(201);
    await expect(page.getByTestId('task-counts')).toContainText('1 task');

    // g h -> Unified Inbox
    await page.keyboard.press('g');
    await page.keyboard.press('h');
    await expect(page.getByTestId('unified-inbox-view')).toBeVisible();
    let overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
    if (screenshotDir) await page.screenshot({ path: `${screenshotDir}/inbox-1440.png` });

    // Mobile 390x844 Inbox check
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('.app-mobile')).toBeVisible();
    await expect(page.getByTestId('unified-inbox-view')).toBeVisible();
    overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      offenders: [...document.querySelectorAll('*')]
        .filter((el) => el.getBoundingClientRect().right > 390.5)
        .slice(0, 8)
        .map((el) => `${el.tagName}.${String((el as HTMLElement).className).slice(0, 32)} right=${Math.round(el.getBoundingClientRect().right)}`),
    }));
    expect(overflow.scrollWidth, JSON.stringify((overflow as { offenders?: string[] }).offenders)).toBeLessThanOrEqual(overflow.clientWidth);
    if (screenshotDir) await page.screenshot({ path: `${screenshotDir}/inbox-390.png` });

    // Back to 1440x900 for g v, g r, Alt+L, g d
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(page.locator('.app-mobile')).toHaveCount(0);

    // g v -> Unverified Queue
    await page.keyboard.press('g');
    await page.keyboard.press('v');
    await expect(page.getByTestId('unverified-queue-view')).toBeVisible();
    if (screenshotDir) await page.screenshot({ path: `${screenshotDir}/verify-1440.png` });

    // g r -> Fleet PR Queue
    await page.keyboard.press('g');
    await page.keyboard.press('r');
    await expect(page.getByTestId('fleet-pr-queue')).toBeVisible();
    if (screenshotDir) await page.screenshot({ path: `${screenshotDir}/prs-1440.png` });

    // g d -> System + Audit Log Mini View
    await page.keyboard.press('g');
    await page.keyboard.press('d');
    await expect(page.getByTestId('route-view-system')).toBeVisible();
    await expect(page.getByTestId('audit-log-mini-view')).toBeVisible();
    if (screenshotDir) await page.screenshot({ path: `${screenshotDir}/system-1440.png` });

    // Alt+L -> non-blocking Quick-Launch Drawer
    await page.keyboard.press('Alt+l');
    await expect(page.getByTestId('quick-launch-drawer')).toBeVisible();
    if (screenshotDir) await page.screenshot({ path: `${screenshotDir}/launch-drawer-1440.png` });
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('quick-launch-drawer')).toBeHidden();
  });

  test('Wave 3 routes: Insights (g i), System + Canonical Audit Log + Quarantine (g d), Schedules Lifecycle (g s)', async ({ page }) => {
    const screenshotDir = process.env.KOOKR_WAVE3_SHOTS;
    for (const vp of VIEWPORTS) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto('/');
      await expect(page.locator('.logo')).toHaveText('KOOKR');
      await expect(page.locator('.health-dot-connected')).toBeVisible();

      // g i -> Insights (I-06)
      await page.keyboard.press('g');
      await page.keyboard.press('i');
      await expect(page.getByTestId('insights-view')).toBeVisible();
      let overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(overflow.scrollWidth, `insights overflow ${vp.name}`).toBeLessThanOrEqual(overflow.clientWidth);
      if (screenshotDir) await page.screenshot({ path: `${screenshotDir}/insights-${vp.width}.png` });

      // g d -> System + Detector Quarantine + Canonical Audit Log (I-06)
      await page.keyboard.press('g');
      await page.keyboard.press('d');
      await expect(page.getByTestId('route-view-system')).toBeVisible();
      await expect(page.getByTestId('detector-quarantine-panel')).toBeVisible();
      await expect(page.getByTestId('canonical-audit-log')).toBeVisible();
      await expect(page.getByTestId('audit-log-mini-view')).toBeVisible();
      overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(overflow.scrollWidth, `system overflow ${vp.name}`).toBeLessThanOrEqual(overflow.clientWidth);
      if (screenshotDir) await page.screenshot({ path: `${screenshotDir}/system-${vp.width}.png` });

      // g s -> Schedules Lifecycle + Playbooks Hygiene + Breaker Timeline (I-02)
      await page.keyboard.press('g');
      await page.keyboard.press('s');
      await expect(page.getByTestId('schedules-lifecycle-view')).toBeVisible();
      await expect(page.getByTestId('exact-count-badge')).toBeVisible();
      await expect(page.getByTestId('breaker-timeline-panel')).toBeVisible();
      overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(overflow.scrollWidth, `schedules overflow ${vp.name}`).toBeLessThanOrEqual(overflow.clientWidth);
      if (screenshotDir) await page.screenshot({ path: `${screenshotDir}/schedules-${vp.width}.png` });
    }
  });
});
