import AxeBuilder from '@axe-core/playwright';
import { resetServer } from './reset-server.js';
import type { APIRequestContext, Page } from '@playwright/test';
import { test, expect } from './fixtures.js';

interface AxeViolationSummary {
  id: string;
  impact: string | null;
  help: string;
  nodes: string[];
}

async function expectNoA11yViolations(page: Page, name: string, includeSelector = 'body') {
  const results = await new AxeBuilder({ page })
    .include(includeSelector)
    .withTags(['wcag2a', 'wcag2aa'])
    // Existing theme contrast debt is tracked outside this smoke layer. Keeping
    // this scan structural makes failures actionable for dashboard/dialog flows.
    .disableRules(['color-contrast'])
    .analyze();

  const violations: AxeViolationSummary[] = results.violations.map((violation) => ({
    id: violation.id,
    impact: violation.impact ?? null,
    help: violation.help,
    nodes: violation.nodes.map((node) => node.target.join(' ')),
  }));

  expect(violations, `${name} accessibility violations`).toEqual([]);
}


async function seedTask(request: APIRequestContext) {
  const response = await request.post('/api/tasks', {
    data: { prompt: 'Investigate accessibility smoke coverage', cwd: '/test/project' },
  });
  expect(response.status()).toBe(201);
}

async function openSelectedTask(page: Page, request: APIRequestContext) {
  await seedTask(request);
  await expect(page.getByTestId('task-counts')).toContainText('1 task');
  const shareButton = page.getByRole('button', { name: 'Share this task' });
  if (await shareButton.isVisible().catch(() => false)) return;
  await page.locator('.healthy-row, .finding-card').first().click();
  await expect(shareButton).toBeVisible();
}

async function runCommandAction(page: Page, actionId: string, query: string) {
  await page.getByTestId('command-trigger').click();
  await page.getByTestId('command-palette-input').fill(query);
  await page.locator(`[data-testid="command-palette-action"][data-action-id="${actionId}"]`).click();
}

test.describe('Accessibility smoke scans', () => {
  test.beforeEach(async ({ page, request }) => {
    await resetServer(request);
    await page.goto('/');
    await expect(page.locator('.logo')).toHaveText('KOOKR');
    await expect(page.locator('.health-dot-connected')).toBeVisible();
  });

  test('dashboard shell has no axe violations and exposes keyboard navigation', async ({ page }) => {
    await expect(page.locator('.findings-empty')).toContainText('No agents running');

    await expectNoA11yViolations(page, 'dashboard shell');

    await page.keyboard.press('Tab');
    await expect(page.locator(':focus')).toBeVisible();
  });

  test('unified icon-rail navigation and fleet drawer have no axe violations (#3617)', async ({ page, request }) => {
    // Round 3 homogenizes All Projects onto the preferred Per-Project 3-pane
    // layout: compact monogram icon rail + FleetOverviewDrawer + tasks pane.
    await page.setViewportSize({ width: 1600, height: 950 });
    await seedTask(request);
    await expect(page.getByTestId('task-counts')).toContainText('1 task');
    const nav = page.getByRole('navigation', { name: 'Projects' });
    await expect(nav).toBeVisible();
    await expect(nav.getByTestId('project-icon-all')).toBeVisible();
    await expect(page.getByTestId('fleet-overview-drawer')).toBeVisible();

    await expectNoA11yViolations(page, 'project icon rail', '[data-testid="project-sidebar"]');
    await expectNoA11yViolations(page, 'fleet overview drawer', '[data-testid="fleet-overview-drawer"]');
  });

  test('launch dialog has no axe violations and closes with Escape', async ({ page }) => {
    await page.getByRole('button', { name: '+ Launch' }).click();

    const dialog = page.getByRole('dialog', { name: 'Launch New Task' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('aria-modal', 'true');

    await expectNoA11yViolations(page, 'launch dialog', '[role="dialog"]');

    const closeButton = dialog.getByLabel('Close', { exact: true });
    const cancelButton = dialog.getByRole('button', { name: 'Cancel' });
    await closeButton.focus();
    await page.keyboard.press('Shift+Tab');
    await expect(cancelButton).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(closeButton).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  test('settings dialog has no axe violations and supports tab focus', async ({ page }) => {
    await runCommandAction(page, 'settings', 'settings');

    const dialog = page.getByRole('dialog', { name: 'Settings' });
    const closeButton = dialog.getByLabel('Close', { exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('aria-modal', 'true');
    await expect(closeButton).toBeFocused();
    await expect(dialog.getByRole('tab', { name: 'General' })).toHaveAttribute('aria-selected', 'true');
    await expect(dialog.getByLabel('Stale agent timeout')).toBeVisible();

    await expectNoA11yViolations(page, 'settings dialog', '[role="dialog"]');

    const footerCloseButton = dialog.getByTestId('settings-dialog-footer').getByRole('button', { name: 'Close' });
    await closeButton.focus();
    await page.keyboard.press('Shift+Tab');
    await expect(footerCloseButton).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(closeButton).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  test('share dialog has no axe violations and closes with Escape', async ({ page, request }) => {
    // Share lives in the facts column, docked only on a pane of 760 px or more
    // (#3561 slice 5a: the labelled navigation narrows the pane at 1280 px).
    await page.setViewportSize({ width: 1600, height: 950 });
    await openSelectedTask(page, request);
    await page.getByRole('button', { name: 'Share this task' }).click();

    const dialog = page.getByRole('dialog', { name: 'Share this task' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Relay connection required');

    await expectNoA11yViolations(page, 'share dialog', '[role="dialog"]');

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  test('diagnostics dialog has no axe violations and traps keyboard focus', async ({ page }) => {
    await page.getByTestId('system-indicator').click();
    await page.getByRole('button', { name: 'Diagnostics' }).click();

    const dialog = page.getByRole('dialog', { name: 'Diagnostics' });
    const closeButton = dialog.getByRole('button', { name: 'Close diagnostics' });
    await expect(dialog).toBeVisible();
    await expect(closeButton).toBeFocused();
    await expectNoA11yViolations(page, 'diagnostics dialog (outcomes tab)', '[role="dialog"]');

    // Wave 3 (I-06) organizes Diagnostics into 4 tabs; verify Audio & Maintenance
    // and Health & Detectors tabs remain reachable and keyboard-trapped.
    await dialog.getByRole('tab', { name: 'Audio & Maintenance' }).click();
    await expect(dialog.getByRole('group', { name: 'Audio alert counts by outcome', includeHidden: true })).toHaveCount(1);
    await expectNoA11yViolations(page, 'diagnostics dialog (audio tab)', '[role="dialog"]');

    await dialog.getByRole('tab', { name: 'Health & Detectors' }).click();
    const lastFocusable = dialog.getByRole('button', { name: /Circuit Breakers/i });
    await closeButton.focus();
    await page.keyboard.press('Shift+Tab');
    await expect(lastFocusable).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(closeButton).toBeFocused();
  });
});
