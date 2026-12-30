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
    const cancelBtn = settingsDialog.getByTestId('settings-dialog-footer').getByRole('button', { name: 'Cancel' });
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

test.describe('R2 UI overhaul gate — Wave 2 & Wave 3 ratchet stubs', () => {
  test.fixme('[W2 I-06] mobile chrome height <= 12% of 844px viewport', async () => {
    // Verify combined sticky TopBar + mobile bottom nav chrome height <= 101px at 390x844.
  });

  test.fixme('[W2 I-06] mobile composer/sheet responds to visualViewport resize', async () => {
    // Verify bottom sheet tracks visualViewport shrink (software keyboard simulation).
  });

  test.fixme('[W2 I-07] sidebar and Unverified sticky-footer have zero scroll bleed', async () => {
    // Verify 68-repo sidebar list and Unverified receipt queue never bleed behind sticky footers.
  });

  test.fixme(`[W2 I-07] sidebar repo count reconciles ${R2_SEED_COUNTS.repos} === ${R2_SEED_COUNTS.repos}`, async () => {
    // Verify all 68 seeded jeanibarz/* repositories are reachable and counted without silent truncation.
  });

  test.fixme('[W2 I-08] scoped body fontDist honors >= 12px floor and weight discipline', async () => {
    // Verify computed font-size distribution across visible body copy stays within R2 token bounds.
  });

  test.fixme('[W2 I-08] GET /api/health reports health.rollup === "degraded" under seeded faults', async () => {
    // Verify unified server-computed health.rollup reflects VRAM 93%, relay outage, and timeout-paused schedules.
  });

  test.fixme('[W2 I-03] detector quarantine Restore applies live-forward without stale revert', async () => {
    // Verify restoring shadowed api_error (74.5%) persists and broadcasts live-forward state.
  });

  test.fixme('[W3 I-02] QuickLaunch exposes 6 workflows and guards Cmd+Enter submit', async () => {
    // Verify all 6 workflow cards launch cleanly and Cmd+Enter requires valid required params.
  });

  test.fixme('[W3 I-02] 5-scope Ctrl+K quick-peek and chord suppression while typing', async () => {
    // Verify @, #, :, /, > scopes update the right-hand quick-peek pane and suppress g-* chords.
  });

  test.fixme('[W3 I-09] Insights parity-OK on matching totals and parity-RED on injected drift', async () => {
    // Seed with costDriftUsd=0 (parity-OK) and costDriftUsd=12.5 (parity-RED) and assert badge/copy.
  });

  test.fixme('[W3 I-09] missing-digest rows are aria-disabled and block click, Enter, and Space', async () => {
    // Verify all 9 seeded missing-digest receipts refuse Verify via pointer, Enter, and Space.
  });

  test.fixme('[W3 I-09] Waived receipts are excluded from Verified count', async () => {
    // Verify waiving a receipt increments Waived without inflating Verified tally.
  });

  test.fixme('[W3 I-10] banned spec-copy regex scan across rendered Wave 1-3 surfaces', async () => {
    // Assert zero leaked internal spec identifiers (e.g., I-0x, Wave N, mock-*.png, TODO) in visible copy.
  });
});
