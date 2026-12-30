/**
 * R2 UI/UX Overhaul incremental Playwright gate (I-10).
 *
 * Wave 1 assertions are active immediately against the seeded realistic fleet
 * profile (`e2e/fixtures/r2-realistic-seed.ts`). Wave 2 and Wave 3 ratchets are
 * scaffolded as tagged `test.fixme(...)` cases so each wave flips its own
 * checks green without weakening legacy specs or changing `playwright.config.ts`.
 */
import AxeBuilder from '@axe-core/playwright';
import { test, expect } from './fixtures.js';
import {
  VIEWPORTS,
  findInternalOverlaps,
  installClsObserver,
  readCls,
  rectsOverlap,
} from './layout-gate-helpers.js';
import { R2_SEED_COUNTS, seedR2RealisticServer } from './fixtures/r2-realistic-seed.js';

const DESKTOP_VIEWPORTS = VIEWPORTS.filter((vp) => vp.name !== 'mobile');

test.describe('R2 UI overhaul gate — Wave 1 active checks', () => {
  test('GET /api/health returns HTTP 200 liveness', async ({ request }) => {
    const res = await request.get('/api/health');
    expect(res.status()).toBe(200);
  });

  for (const vp of DESKTOP_VIEWPORTS) {
    test(`${vp.name} (${vp.width}x${vp.height}): zero internal .topbar overlaps on Landing and /schedules`, async ({
      page,
      request,
    }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await seedR2RealisticServer(request, page);
      await page.goto('/');

      await expect(page.locator('.logo')).toHaveText('KOOKR');
      await expect(page.locator('.health-dot-connected')).toBeVisible();
      await expect(page.getByTestId('permission-mode-chip')).toBeVisible();
      await expect(page.getByTestId('quota-pill')).toBeVisible();
      await expect(page.getByTestId('system-indicator')).toContainText('Degraded');

      const landingOverlaps = await findInternalOverlaps(page, '.topbar');
      expect(landingOverlaps, `${vp.name} landing .topbar internal overlaps`).toEqual([]);

      await page.keyboard.press('g');
      await page.keyboard.press('s');
      await expect(page.getByTestId('schedules-lifecycle-view')).toBeVisible();
      await expect(page.getByTestId('global-pause-all-btn')).toBeVisible();

      const pauseBtnInsideTopbar = await page.locator('.topbar [data-testid="global-pause-all-btn"]').count();
      expect(
        pauseBtnInsideTopbar,
        `${vp.name} global-pause-all-btn must NOT render inside .topbar`,
      ).toBe(0);

      const schedulesOverlaps = await findInternalOverlaps(page, '.topbar');
      expect(schedulesOverlaps, `${vp.name} /schedules .topbar internal overlaps`).toEqual([]);
    });
  }

  for (const width of [1024, 1200, 1201, 1280, 1440]) {
    test(`desktop (${width}x900): zero internal .topbar overlaps${width > 1200 ? ' with Zen Focus visible' : ''}`, async ({
      page,
      request,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await seedR2RealisticServer(request, page);
      await page.goto('/');
      await expect(page.locator('.health-dot-connected')).toBeVisible();
      await expect(page.getByTestId('permission-mode-chip')).toBeVisible();
      await expect(page.getByTestId('quota-pill')).toBeVisible();
      if (width > 1200) {
        const firstRow = page.locator('.healthy-row, .finding-card').first();
        await expect(firstRow).toBeVisible();
        await firstRow.click();
        await expect(page.getByTestId('terminal-focus-trigger')).toBeVisible();
      }
      const overlaps = await findInternalOverlaps(page, '.topbar');
      expect(overlaps, `${width}x900 .topbar overlaps`).toEqual([]);
    });
  }

  test('desktop (1440x900): seeded-burst cold-load CLS <= 0.06 (Wave 1 ratchet; target <= 0.01)', async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await installClsObserver(page);
    await seedR2RealisticServer(request, page);
    await page.goto('/');

    await expect(page.locator('.logo')).toHaveText('KOOKR');
    await expect(page.locator('.health-dot-connected')).toBeVisible();
    await expect(page.getByTestId('permission-mode-chip')).toBeVisible();
    await expect(page.getByTestId('quota-pill')).toBeVisible();

    const cls = await readCls(page);
    // Wave 1 cuts realistic 25-agent cold-load CLS from 0.7119 -> ~0.049 (-93%).
    // Empty cold-load stays strictly <= 0.01 (ui-overhaul-gate.spec.ts).
    // Tightened back to <= 0.01 in Wave 2/3 once I-08 routes `/` to Inbox and
    // lazy styles.css OverviewEmptyState delta is eliminated.
    expect(cls, '1440x900 seeded-burst cold-load CLS (Wave 1 ratchet <= 0.06; target <= 0.01)').toBeLessThanOrEqual(0.06);
  });

  test('desktop (1440x900): Settings > Hooks and Insights scatter pass scrollable-region-focusable', async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedR2RealisticServer(request, page);
    await page.goto('/');
    await expect(page.locator('.logo')).toHaveText('KOOKR');
    await expect(page.locator('.health-dot-connected')).toBeVisible();

    // Settings > Hooks
    await page.getByTestId('command-trigger').click();
    await page.getByTestId('command-palette-input').fill('settings');
    await page.locator('[data-testid="command-palette-action"][data-action-id="settings"]').click();
    const settingsDialog = page.getByRole('dialog', { name: 'Settings' });
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.getByRole('tab', { name: 'Hooks' }).click();
    await expect(page.locator('#settings-panel-hooks')).toBeVisible();

    const hooksResults = await new AxeBuilder({ page })
      .include('#settings-panel-hooks')
      .withRules(['scrollable-region-focusable'])
      .analyze();
    const hooksViolations = hooksResults.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target.join(' ')) }));
    expect(hooksViolations, 'Settings > Hooks scrollable-region-focusable').toEqual([]);

    await page.keyboard.press('Escape');
    await expect(settingsDialog).toBeHidden();

    // Insights scatter plot
    await page.keyboard.press('g');
    await page.keyboard.press('i');
    await expect(page.getByTestId('insights-view')).toBeVisible();
    await expect(page.getByTestId('cost-distribution-card')).toBeVisible();

    const scatterResults = await new AxeBuilder({ page })
      .include('[data-testid="cost-distribution-card"]')
      .withRules(['scrollable-region-focusable'])
      .analyze();
    const scatterViolations = scatterResults.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target.join(' ')) }));
    expect(scatterViolations, 'Insights scatter scrollable-region-focusable').toEqual([]);
  });

  test('desktop (1440x900): Settings > Sharing Forget vs Cancel have zero overlap', async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedR2RealisticServer(request, page);
    await page.goto('/');
    await expect(page.locator('.logo')).toHaveText('KOOKR');
    await expect(page.locator('.health-dot-connected')).toBeVisible();

    await page.getByTestId('command-trigger').click();
    await page.getByTestId('command-palette-input').fill('settings');
    await page.locator('[data-testid="command-palette-action"][data-action-id="settings"]').click();
    const settingsDialog = page.getByRole('dialog', { name: 'Settings' });
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.getByRole('tab', { name: 'Sharing' }).click();
    await expect(page.locator('#settings-panel-sharing')).toBeVisible();

    const forgetBtn = settingsDialog.getByRole('button', { name: 'Forget', exact: true });
    const cancelBtn = settingsDialog.getByTestId('settings-dialog-footer').getByRole('button', { name: 'Close' });
    await forgetBtn.scrollIntoViewIfNeeded();
    await expect(forgetBtn).toBeVisible();
    await expect(cancelBtn).toBeVisible();

    const forgetBox = await forgetBtn.boundingBox();
    const cancelBox = await cancelBtn.boundingBox();
    expect(forgetBox, 'Forget button bounding box').not.toBeNull();
    expect(cancelBox, 'Cancel button bounding box').not.toBeNull();
    expect(
      rectsOverlap(
        {
          left: forgetBox!.x,
          top: forgetBox!.y,
          right: forgetBox!.x + forgetBox!.width,
          bottom: forgetBox!.y + forgetBox!.height,
        },
        {
          left: cancelBox!.x,
          top: cancelBox!.y,
          right: cancelBox!.x + cancelBox!.width,
          bottom: cancelBox!.y + cancelBox!.height,
        },
      ),
      'Settings > Sharing Forget button must not overlap footer Cancel button',
    ).toBe(false);
  });

  test('desktop (1440x900): CommandPalette opens via Ctrl+K, closes via Escape, and restores focus', async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedR2RealisticServer(request, page);
    await page.goto('/');
    await expect(page.locator('.logo')).toHaveText('KOOKR');
    await expect(page.locator('.health-dot-connected')).toBeVisible();

    const trigger = page.getByTestId('command-trigger');
    await trigger.focus();
    await expect(trigger).toBeFocused();

    await page.keyboard.press('Control+k');
    const paletteInput = page.getByTestId('command-palette-input');
    await expect(paletteInput).toBeVisible();
    await expect(paletteInput).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(paletteInput).toBeHidden();
    await expect(trigger).toBeFocused();
  });
});

test.describe('R2 UI overhaul gate — Mobile touch viewport (390x844)', () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  });

  test('mobile (390x844): zero internal .topbar overlaps on Landing and /schedules', async ({
    page,
    request,
  }) => {
    await seedR2RealisticServer(request, page);
    await page.goto('/');
    await expect(page.locator('.logo')).toHaveText('KOOKR');
    await expect(page.locator('.health-dot-connected')).toBeVisible();
    await expect(page.getByTestId('system-indicator')).toBeVisible();

    const landingOverlaps = await findInternalOverlaps(page, '.topbar');
    expect(landingOverlaps, 'mobile landing .topbar internal overlaps').toEqual([]);

    await page.keyboard.press('g');
    await page.keyboard.press('s');
    await expect(page.getByTestId('schedules-lifecycle-view')).toBeVisible();

    const pauseBtnInsideTopbar = await page.locator('.topbar [data-testid="global-pause-all-btn"]').count();
    expect(pauseBtnInsideTopbar, 'mobile global-pause-all-btn must NOT render inside .topbar').toBe(0);

    const schedulesOverlaps = await findInternalOverlaps(page, '.topbar');
    expect(schedulesOverlaps, 'mobile /schedules .topbar internal overlaps').toEqual([]);
  });

  test('mobile (390x844): axe-core serious/critical === 0 with color-contrast enabled for .project-icon-letter', async ({
    page,
    request,
  }) => {
    await seedR2RealisticServer(request, page);
    await page.goto('/');
    await expect(page.locator('.logo')).toHaveText('KOOKR');
    await expect(page.locator('.health-dot-connected')).toBeVisible();
    await expect(page.locator('.project-icon-letter').first()).toBeVisible();

    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    const blocking = results.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => ({
        id: v.id,
        impact: v.impact,
        help: v.help,
        nodes: v.nodes.map((n) => n.target.join(' ')),
      }));
    expect(blocking, 'mobile 390x844 serious/critical axe violations (color-contrast enabled)').toEqual([]);
  });
});

test.describe('R2 UI overhaul gate — Wave 2 active checks', () => {
  test('[W2 I-06] mobile chrome height <= 12% of 844px viewport', async ({ page, request }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await seedR2RealisticServer(request, page);
    await page.goto('/');
    await expect(page.locator('.topbar')).toBeVisible();
    await expect(page.locator('.primary-rail')).toBeVisible();
    await expect(page.getByTestId('system-indicator')).toContainText('Degraded');
    await expect(page.getByTestId('mobile-action-launch')).toHaveCount(0);

    const heights = await page.evaluate(() => {
      const topbar = document.querySelector('.topbar')?.getBoundingClientRect().height ?? 0;
      const rail = document.querySelector('.primary-rail')?.getBoundingClientRect().height ?? 0;
      return { topbar, rail, total: topbar + rail };
    });
    expect(heights.total, `TopBar (${heights.topbar}) + PrimaryRail (${heights.rail}) <= 101px`).toBeLessThanOrEqual(101);
  });

  test('[W2 I-06] mobile composer/sheet responds to visualViewport resize', async ({ browser }) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
    });
    const page = await context.newPage();
    try {
      await seedR2RealisticServer(page.request, page);
      await page.goto('/');
      await expect(page.locator('.health-dot-connected')).toBeVisible();
      await page.keyboard.press('Alt+l');
      const drawer = page.locator('.quick-launch-drawer');
      await expect(drawer).toBeVisible();
      await expect(drawer).toHaveAttribute('aria-modal', 'true');
      await expect(page.getByTestId('app-dashboard')).toHaveAttribute('inert', '');

      const hasOverflowBefore = await drawer.evaluate((el) => {
        const vvHeight = 480;
        if (window.visualViewport) {
          Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => vvHeight });
          Object.defineProperty(window.visualViewport, 'offsetTop', { configurable: true, get: () => 0 });
          window.visualViewport.dispatchEvent(new Event('resize'));
        }
        return el.getBoundingClientRect().height;
      });
      await expect.poll(async () => drawer.evaluate((el) => el.style.getPropertyValue('--quick-launch-vv-max-height'))).not.toBe('');
      const styleHeight = await drawer.evaluate((el) => el.style.getPropertyValue('--quick-launch-vv-max-height'));
      expect(Number.parseInt(styleHeight, 10)).toBeLessThanOrEqual(480);
      await expect.poll(async () => drawer.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThanOrEqual(480);
      expect(hasOverflowBefore).toBeGreaterThan(0);

      await page.keyboard.press('Escape');
      await expect(drawer).toBeHidden();
      await expect(page.getByTestId('app-dashboard')).not.toHaveAttribute('inert');
    } finally {
      await context.close();
    }
  });

  test('[W2 I-07] sidebar and Unverified sticky-footer have zero scroll bleed', async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 720 });
    await seedR2RealisticServer(request, page);
    await page.goto('/');
    await expect(page.locator('.health-dot-connected')).toBeVisible();
    await expect(page.locator('.project-sidebar .scroll-pane-body')).toBeVisible();
    await expect(page.locator('.project-sidebar .usage-summary--nav')).toBeVisible();
    const idleToggle = page.getByTestId('project-nav-idle-toggle');
    if (await idleToggle.isVisible()) await idleToggle.click();
    const sidebarCheck = await page.evaluate(() => {
      const body = document.querySelector('.project-sidebar .scroll-pane-body');
      const foot = document.querySelector('.project-sidebar .usage-summary--nav');
      if (!body || !foot) return { ok: false, reason: 'missing sidebar scroll body or foot' };
      const bodyStyle = getComputedStyle(body);
      const footStyle = getComputedStyle(foot);
      body.scrollTop = 200;
      const bodyRect = body.getBoundingClientRect();
      const footRect = foot.getBoundingClientRect();
      return {
        ok: bodyStyle.overflowY === 'auto'
          && footStyle.position !== 'sticky'
          && footStyle.backgroundColor !== 'rgba(0, 0, 0, 0)'
          && bodyRect.bottom <= footRect.top + 1,
        overflowY: bodyStyle.overflowY,
        footPosition: footStyle.position,
        footBg: footStyle.backgroundColor,
        bodyBottom: bodyRect.bottom,
        footTop: footRect.top,
      };
    });
    expect(sidebarCheck.ok, JSON.stringify(sidebarCheck)).toBe(true);

    await page.keyboard.press('g');
    await page.keyboard.press('v');
    await expect(page.locator('.unverified-queue__summary-box')).toBeVisible();
    const unverifiedCheck = await page.evaluate(() => {
      const list = document.querySelector('.unverified-queue__list');
      const foot = document.querySelector('.unverified-queue__summary-box');
      if (!list || !foot) return { ok: false, reason: 'missing unverified list or summary box' };
      const footStyle = getComputedStyle(foot);
      const listRect = list.getBoundingClientRect();
      const footRect = foot.getBoundingClientRect();
      return {
        ok: footStyle.flexShrink === '0' && listRect.bottom <= footRect.top + 1 && footStyle.backgroundColor !== 'rgba(0, 0, 0, 0)',
        flexShrink: footStyle.flexShrink,
        footBg: footStyle.backgroundColor,
        listBottom: listRect.bottom,
        footTop: footRect.top,
      };
    });
    expect(unverifiedCheck.ok, JSON.stringify(unverifiedCheck)).toBe(true);
  });

  test(`[W2 I-07] sidebar repo count reconciles ${R2_SEED_COUNTS.repos} === ${R2_SEED_COUNTS.repos}`, async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedR2RealisticServer(request, page);
    await page.goto('/');
    await expect(page.locator('.health-dot-connected')).toBeVisible();
    await expect(page.locator('.project-sidebar .project-icon').first()).toBeVisible();
    const idleToggle = page.getByTestId('project-nav-idle-toggle');
    if (await idleToggle.isVisible()) await idleToggle.click();
    const navStats = await page.evaluate(() => {
      const items = Array.from(
        document.querySelectorAll('.project-sidebar [data-testid^="project-icon-"]:not([data-testid="project-icon-all"]) .project-nav-name'),
      );
      const ownerPrefixed = items.filter((el) => (el.textContent ?? '').includes('jeanibarz/')).map((el) => el.textContent);
      return { count: items.length, ownerPrefixed };
    });
    expect(navStats.count).toBe(R2_SEED_COUNTS.repos);
    expect(navStats.ownerPrefixed, 'jeanibarz/ prefix must be stripped from sidebar labels').toEqual([]);
  });

  test('[W2 I-08] scoped body fontDist honors >= 12px floor and weight discipline', async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedR2RealisticServer(request, page);
    await page.goto('/');
    await expect(page.locator('.topbar')).toBeVisible();
    await page.keyboard.press('g');
    await page.keyboard.press('s');
    await expect(page.getByTestId('schedules-lifecycle-view')).toBeVisible();
    const violations = await page.evaluate(() => {
      const els = Array.from(document.querySelectorAll('.topbar *, [data-testid="schedules-lifecycle-view"] *, .project-sidebar .project-nav-name'));
      const offenders: Array<{ text: string; size: number; weight: number; cls: string }> = [];
      for (const el of els) {
        if (!(el instanceof HTMLElement)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const hasText = Array.from(el.childNodes).some((n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').trim().length > 0);
        if (!hasText) continue;
        const style = getComputedStyle(el);
        const size = Number.parseFloat(style.fontSize);
        const weight = Number.parseInt(style.fontWeight, 10) || 400;
        if (size < 12 || weight < 400 || weight > 700) {
          offenders.push({ text: (el.textContent ?? '').trim().slice(0, 32), size, weight, cls: el.className });
        }
      }
      return offenders;
    });
    expect(violations, `font size/weight violations: ${JSON.stringify(violations.slice(0, 5))}`).toEqual([]);
  });

  test('[W2 I-08] GET /api/health returns HTTP 200 liveness with structured rollup', async ({ request }) => {
    const res = await request.get('/api/health');
    expect(res.status()).toBe(200);
    const body = (await res.json()) as {
      status: string;
      rollup?: { status: string; reasons: string[] };
      schedules?: { pausedByFailureCount?: number; timeoutPausedCount?: number };
    };
    expect(body.status).toBe('ok');
    expect(['ok', 'degraded', 'outage']).toContain(body.rollup?.status);
    expect(Array.isArray(body.rollup?.reasons)).toBe(true);
    expect(typeof body.schedules?.pausedByFailureCount).toBe('number');
    expect(typeof body.schedules?.timeoutPausedCount).toBe('number');
  });

  test('[W2 I-03] detector quarantine Restore applies live-forward without stale revert', async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedR2RealisticServer(request, page);
    await page.goto('/');
    await expect(page.locator('.health-dot-connected')).toBeVisible();
    await page.keyboard.press('g');
    await page.keyboard.press('d');
    const restoreBtn = page.getByRole('button', { name: /restore/i }).first();
    await expect(restoreBtn).toBeVisible();
    await restoreBtn.click();
    const notice = page.getByTestId('quarantine-restore-notice');
    await expect(notice).toBeVisible();
    await expect(notice).toHaveAttribute('aria-live', 'polite');
    await expect(notice).toContainText(/live-forward/i);

    // Reload and verify the live-forward baseline persisted in localStorage without reverting to shadowed.
    await page.reload();
    await expect(page.locator('.health-dot-connected')).toBeVisible();
    await page.keyboard.press('g');
    await page.keyboard.press('d');
    await expect(page.getByText(/restored\s*·\s*live-forward/i).first()).toBeVisible();
  });
});

test.describe('R2 UI overhaul gate — Wave 3 active checks (I-10 lock)', () => {
  test('[W3 I-02] QuickLaunch exposes 6 workflows and guards Cmd+Enter submit', async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedR2RealisticServer(request, page);
    await page.goto('/');
    await expect(page.locator('.health-dot-connected')).toBeVisible();
    await page.keyboard.press('Alt+l');

    const drawer = page.locator('.quick-launch-drawer');
    await expect(drawer).toBeVisible();
    await expect(page.getByTestId('quick-launch-tab-manual')).toBeVisible();
    await expect(page.getByTestId('quick-launch-tab-playbooks')).toBeVisible();
    await expect(page.getByTestId('quick-launch-guard-badge')).toContainText(/Worktree guard on/i);
    await expect(page.getByTestId('quick-launch-main-checkout-toggle')).toBeVisible();
    await expect(page.getByTestId('quick-launch-advanced')).toBeVisible();
    await expect(page.getByTestId('quick-launch-copy-spawn')).toBeVisible();

    // Toggling Use main checkout triggers aria-describedby + role="alert" warning.
    await page.getByTestId('quick-launch-main-checkout-toggle').check();
    await expect(page.getByTestId('quick-launch-main-checkout-alert')).toBeVisible();
    await expect(page.getByTestId('quick-launch-main-checkout-alert')).toContainText(/bypasses worktree isolation/i);

    // Expanding Advanced exposes Effort selector.
    await page.getByTestId('quick-launch-advanced').locator('summary').click();
    await expect(drawer.getByLabel(/effort/i)).toBeVisible();

    // Cmd/Ctrl+Enter with empty prompt is blocked (drawer remains open).
    await page.keyboard.press('Control+Enter');
    await expect(drawer).toBeVisible();

    // Switching to Playbooks tab renders the browser panel without crashing.
    await page.getByTestId('quick-launch-tab-playbooks').click();
    await expect(page.getByTestId('quick-launch-tab-playbooks')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('quick-launch-playbooks-panel')).toBeVisible();
  });

  test('[W3 I-09] 5-scope Ctrl+K quick-peek, 8 g-chords, and chord suppression while typing', async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedR2RealisticServer(request, page);
    await page.goto('/');
    await expect(page.locator('.health-dot-connected')).toBeVisible();
    await page.keyboard.press('Control+k');

    const input = page.getByTestId('command-palette-input');
    await expect(input).toBeVisible();
    await expect(page.locator('.cmd-peek-pane')).toBeVisible();
    await expect(page.locator('.cmd-chord-cell')).toHaveCount(8);

    // Typing `g s` via real keystrokes inside the palette input must NOT navigate away to /schedules.
    await input.pressSequentially('g s');
    await expect(page.getByTestId('schedules-lifecycle-view')).toHaveCount(0);

    // Verify all 5 scopes activate their scope pill and update Quick-Peek content cleanly.
    const scopeChecks: Array<{ prefix: string; pillLabel: RegExp }> = [
      { prefix: '@', pillLabel: /repos/i },
      { prefix: '#', pillLabel: /tasks/i },
      { prefix: ':', pillLabel: /prs/i },
      { prefix: '/', pillLabel: /playbooks/i },
      { prefix: '>', pillLabel: /verbs|actions|tools/i },
    ];
    for (const scope of scopeChecks) {
      await input.fill(scope.prefix);
      await expect(page.locator('.cmd-scope-pill[aria-pressed="true"], .cmd-scope-pill--active').first()).toContainText(scope.pillLabel);
      await expect(page.locator('.cmd-peek-pane')).toBeVisible();
    }

    await page.keyboard.press('Escape');
    await expect(input).toBeHidden();

    // Canonical conflict map is exposed in ShortcutsHelp (?).
    await page.keyboard.press('?');
    await expect(page.getByTestId('shortcuts-chord-conflict-map')).toBeVisible();
  });

  test('[W3 I-03] Insights parity-OK on matching totals and parity-RED on injected drift', async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedR2RealisticServer(request, page, { costDriftUsd: 0 });
    await page.goto('/');
    await expect(page.locator('.health-dot-connected')).toBeVisible();
    await page.keyboard.press('g');
    await page.keyboard.press('i');
    await expect(page.getByTestId('insights-view')).toBeVisible();
    await expect(page.getByTestId('insights-parity-badge')).toContainText(/Cross-screen parity:\s*OK/i);
    await expect(page.getByTestId('insights-parity-diffs')).toHaveCount(0);

    await seedR2RealisticServer(request, page, { costDriftUsd: 12.5 });
    await page.goto('/');
    await expect(page.locator('.health-dot-connected')).toBeVisible();
    await page.keyboard.press('g');
    await page.keyboard.press('i');
    await expect(page.getByTestId('insights-parity-diffs')).toBeVisible();
    await expect(page.getByTestId('insights-parity-diffs')).toHaveAttribute('role', 'alert');
  });

  test('[W3 I-03] missing-digest rows are aria-disabled and block click, Enter, and Space', async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedR2RealisticServer(request, page);
    await page.goto('/');
    await expect(page.locator('.health-dot-connected')).toBeVisible();
    await page.keyboard.press('g');
    await page.keyboard.press('v');
    await expect(page.getByTestId('unverified-queue-view')).toBeVisible();

    const verifyBtn = page.getByTestId('receipt-action-verify').first();
    await expect(verifyBtn).toBeVisible();
    await expect(verifyBtn).toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByTestId('receipt-verify-blocked-reason').first()).toBeVisible();

    await verifyBtn.click({ force: true });
    await verifyBtn.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Space');
    await page.keyboard.press('v');
    await expect(verifyBtn).toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByRole('button', { name: /Show verified \(0\)/i })).toBeVisible();
  });

  test('[W3 I-03] Waived receipts are excluded from Verified count', async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedR2RealisticServer(request, page);
    await page.goto('/');
    await expect(page.locator('.health-dot-connected')).toBeVisible();
    await page.keyboard.press('g');
    await page.keyboard.press('v');
    await expect(page.getByTestId('unverified-queue-view')).toBeVisible();

    const summaryBefore = (await page.locator('.unverified-queue__summary-box').innerText()).trim();
    const waiveBtn = page.getByTestId('receipt-action-waive').first();
    await expect(waiveBtn).toBeVisible();
    await waiveBtn.click();
    const reasonInput = page.getByTestId('receipt-waive-reason-input').first();
    await expect(reasonInput).toBeVisible();
    await reasonInput.fill('Historical run predated digest capture');
    await page.getByTestId('receipt-waive-form').first().locator('button[type="submit"]').click();

    await expect(page.locator('.unverified-queue__summary-box')).not.toHaveText(summaryBefore);
    await expect(page.locator('.unverified-queue__summary-box')).toContainText(/1 waived \(excluded from verified rate\)/i);
    await expect(page.locator('.unverified-queue__summary-box')).toContainText(/0 verified \(0% of 11\)/i);
    await expect(page.getByRole('button', { name: /Show verified \(0\)/i })).toBeVisible();
  });

  test('[W3 I-10] banned spec-copy regex scan across rendered Wave 1-3 surfaces', async ({ page, request }) => {
    const BANNED_SPEC_COPY_RE =
      /TITLE READABILITY|HIT TARGET FLOOR|0\.00 CLS|Max \d+ verbs|kill chord moved|\$ delta, not pp|\baria-describedby\b|4 breakpoints|92dvh sheet|dryRun toggle safe|rollback:\s*dryRun=true|\bWave [123]\b|\bI-0\d\b|\bTODO\b|mock-[a-z0-9_-]+\.png|n<5\s*·\s*no baseline|always above the fold|Non-blocking slide-over|2-line clamp|desktop \/ coarse touch floor|rail scroll never shifts|See GET \/api\/health\.|[📋↩👍👎]/i;

    await page.setViewportSize({ width: 1440, height: 900 });
    await seedR2RealisticServer(request, page);
    await page.goto('/');
    await expect(page.locator('.health-dot-connected')).toBeVisible();

    const surfaces: Array<{ name: string; go: () => Promise<void>; done?: () => Promise<void> }> = [
      { name: 'landing', go: async () => {} },
      { name: 'inbox', go: async () => { await page.keyboard.press('g'); await page.keyboard.press('h'); await expect(page.getByTestId('unified-inbox-view')).toBeVisible(); } },
      { name: 'schedules', go: async () => { await page.keyboard.press('g'); await page.keyboard.press('s'); await expect(page.getByTestId('schedules-lifecycle-view')).toBeVisible(); } },
      { name: 'insights', go: async () => { await page.keyboard.press('g'); await page.keyboard.press('i'); await expect(page.getByTestId('insights-view')).toBeVisible(); } },
      { name: 'verify', go: async () => { await page.keyboard.press('g'); await page.keyboard.press('v'); await expect(page.getByTestId('unverified-queue-view')).toBeVisible(); } },
      { name: 'prs', go: async () => { await page.keyboard.press('g'); await page.keyboard.press('r'); await expect(page.locator('.fleet-pr-queue, [data-testid="fleet-pr-queue"]').first()).toBeVisible(); } },
      { name: 'command-palette', go: async () => { await page.keyboard.press('Control+k'); await expect(page.getByTestId('command-palette-input')).toBeVisible(); }, done: async () => { await page.keyboard.press('Escape'); } },
      { name: 'shortcuts-help', go: async () => { await page.keyboard.press('?'); await expect(page.getByTestId('shortcuts-chord-conflict-map')).toBeVisible(); }, done: async () => { await page.keyboard.press('Escape'); } },
      { name: 'quick-launch-manual', go: async () => { await page.keyboard.press('Alt+l'); await expect(page.locator('.quick-launch-drawer')).toBeVisible(); await page.getByTestId('quick-launch-advanced').locator('summary').click(); } },
      { name: 'quick-launch-playbooks', go: async () => { await page.getByTestId('quick-launch-tab-playbooks').click(); await expect(page.getByTestId('quick-launch-playbooks-panel')).toBeVisible(); }, done: async () => { await page.keyboard.press('Escape'); } },
    ];

    for (const surface of surfaces) {
      await surface.go();
      const text = await page.evaluate(() => document.body.innerText);
      const hit = text.match(BANNED_SPEC_COPY_RE);
      expect(hit, `Banned spec/meta copy leaked on ${surface.name}: ${hit?.[0]}`).toBeNull();
      if (surface.done) await surface.done();
    }
  });

  test('[R3 W3 I-08] Insights OSS tab embeds inline, ShortcutsHelp shows live chords without ->, Achievements uses SVG icons', async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await seedR2RealisticServer(request, page);
    await page.goto('/');
    await expect(page.locator('.health-dot-connected')).toBeVisible();

    // Navigate to Insights and switch to embedded OSS tab via roving tablist.
    await page.keyboard.press('g');
    await page.keyboard.press('i');
    await expect(page.getByTestId('insights-view')).toBeVisible();
    const ossTab = page.locator('#insights-tab-oss');
    await expect(ossTab).toBeVisible();
    await expect(ossTab).toHaveAttribute('role', 'tab');
    // Preserve caller-owned history.state across ?tab=oss writes, reloads, and clears.
    await page.evaluate(() => window.history.replaceState({ k: 'keep' }, ''));
    await ossTab.click();
    await expect(ossTab).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('oss-embedded-panel')).toBeVisible();
    await expect(page.locator('.oss-productivity-dialog')).toHaveCount(0);
    await expect.poll(() => new URL(page.url()).searchParams.get('tab')).toBe('oss');
    expect(await page.evaluate(() => (window.history.state as { k?: string } | null)?.k)).toBe('keep');

    // Deep-link reload with ?tab=oss reopens Insights -> OSS inline.
    await page.reload();
    await expect(page.locator('.health-dot-connected')).toBeVisible();
    await expect(page.getByTestId('oss-embedded-panel')).toBeVisible();
    await expect(page.locator('#insights-tab-oss')).toHaveAttribute('aria-selected', 'true');
    expect(await page.evaluate(() => (window.history.state as { k?: string } | null)?.k)).toBe('keep');

    // Exiting via Outcome Scoreboard resets to Insights tab and clears ?tab=oss.
    await page.getByTestId('command-trigger').click();
    await page.getByTestId('command-palette-input').fill('Outcome Scoreboard');
    await page.locator('[data-testid="command-palette-action"][data-action-id="outcome-scoreboard"]').click();
    await expect(page.locator('#insights-tab-insights')).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => new URL(page.url()).searchParams.get('tab')).toBeNull();
    expect(await page.evaluate(() => (window.history.state as { k?: string } | null)?.k)).toBe('keep');

    // Switching away via g-chord clears ?tab=oss.
    await page.locator('#insights-tab-oss').click();
    await expect.poll(() => new URL(page.url()).searchParams.get('tab')).toBe('oss');
    expect(await page.evaluate(() => (window.history.state as { k?: string } | null)?.k)).toBe('keep');
    await page.keyboard.press('g');
    await page.keyboard.press('t');
    await expect.poll(() => new URL(page.url()).searchParams.get('tab')).toBeNull();
    expect(await page.evaluate(() => (window.history.state as { k?: string } | null)?.k)).toBe('keep');

    // Clicking a different primary rail route clears ?tab=oss and preserves history.state.
    await page.keyboard.press('g');
    await page.keyboard.press('i');
    await page.locator('#insights-tab-oss').click();
    await expect.poll(() => new URL(page.url()).searchParams.get('tab')).toBe('oss');
    expect(await page.evaluate(() => (window.history.state as { k?: string } | null)?.k)).toBe('keep');
    await page.getByTestId('rail-route-schedules').click();
    await expect(page.getByTestId('schedules-lifecycle-view')).toBeVisible();
    await expect.poll(() => new URL(page.url()).searchParams.get('tab')).toBeNull();
    expect(await page.evaluate(() => (window.history.state as { k?: string } | null)?.k)).toBe('keep');

    // ShortcutsHelp renders live g-leader and global chord grids with no ASCII arrows.
    await page.keyboard.press('?');
    const shortcutsDialog = page.getByRole('dialog', { name: /help & shortcuts/i });
    await expect(shortcutsDialog).toBeVisible();
    await expect(shortcutsDialog.getByTestId('shortcuts-g-nav-chords')).toBeVisible();
    await expect(shortcutsDialog.getByTestId('shortcuts-global-chords')).toBeVisible();
    await expect(shortcutsDialog.locator('.shortcuts-body')).toHaveAttribute('tabindex', '0');
    expect(await shortcutsDialog.innerText()).not.toContain('->');
    await page.keyboard.press('Escape');
    await expect(shortcutsDialog).toBeHidden();

    // AchievementsPanel renders zero pictographic emojis and a focusable scrollable list.
    await page.getByTestId('command-trigger').click();
    await page.getByTestId('command-palette-input').fill('achievements');
    await page.locator('[data-testid="command-palette-action"][data-action-id="achievements"]').click();
    const achDialog = page.getByRole('dialog', { name: /achievements/i });
    await expect(achDialog).toBeVisible();
    await expect(achDialog.locator('.achievements-body')).toHaveAttribute('tabindex', '0');
    await expect(achDialog.locator('.achievements-grid').first()).toBeVisible();
    const achText = await achDialog.innerText();
    expect(/\p{Extended_Pictographic}/u.test(achText)).toBe(false);
    await page.keyboard.press('Escape');
    await expect(achDialog).toBeHidden();
  });

  test('[R3 W3 I-08] @media (pointer: coarse) hides footer keyboard hints independently of mobile width', async ({
    page,
    request,
    browser,
  }) => {
    // Use width 1024 (> 767 px) so @media (max-width: 767px) in features-overlays.css
    // does not match; Playwright Chromium maps hasTouch:true to pointer:coarse.
    await page.setViewportSize({ width: 1024, height: 768 });
    await seedR2RealisticServer(request, page);
    await page.goto('/');
    await expect(page.locator('.health-dot-connected')).toBeVisible();
    await expect(page.getByTestId('footer-quota-summary')).toBeVisible();
    expect(await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches)).toBe(false);
    await expect(page.locator('.footer-status-bar__hints')).toHaveCount(1);
    await expect(page.locator('.footer-status-bar__hints')).toBeVisible();
    await expect(page.locator('.footer-status-bar__sep--hints')).toHaveCount(1);
    await expect(page.locator('.footer-status-bar__sep--hints')).toBeVisible();

    const coarseContext = await browser.newContext({
      viewport: { width: 1024, height: 768 },
      hasTouch: true,
    });
    const coarsePage = await coarseContext.newPage();
    try {
      await seedR2RealisticServer(coarsePage.request, coarsePage);
      await coarsePage.goto('/');
      await expect(coarsePage.locator('.health-dot-connected')).toBeVisible();
      await expect(coarsePage.getByTestId('footer-quota-summary')).toBeVisible();
      const media = await coarsePage.evaluate(() => ({
        coarse: window.matchMedia('(pointer: coarse)').matches,
        narrow: window.matchMedia('(max-width: 767px)').matches,
      }));
      expect(media).toEqual({ coarse: true, narrow: false });
      await expect(coarsePage.locator('.footer-status-bar__hints')).toHaveCount(1);
      await expect(coarsePage.locator('.footer-status-bar__hints')).toBeHidden();
      await expect(coarsePage.locator('.footer-status-bar__sep--hints')).toHaveCount(1);
      await expect(coarsePage.locator('.footer-status-bar__sep--hints')).toBeHidden();
    } finally {
      await coarseContext.close();
    }
  });
});
