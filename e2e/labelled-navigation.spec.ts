/**
 * Project navigation rail (#3561 slice 5a, updated for Round 3 Wave 1 I-01).
 *
 * Round 3 Wave 1 (I-01, commit b34ead23b) homogenized All Projects onto the
 * compact 3-pane layout (`labelled={false}` 52 px monogram icon rail +
 * FleetOverviewDrawer) at all desktop widths, replacing the wide 212 px
 * labelled sidebar and its idle-project toggle.
 */
import { test, expect } from './fixtures.js';
import { resetServer } from './reset-server.js';
import type { APIRequestContext } from '@playwright/test';
import { getTmuxNameForPrompt, injectSessionStart, injectStopEvent, injectToolUse } from './battle-helpers.js';

async function launch(request: APIRequestContext, prompt: string): Promise<string> {
  const res = await request.post('/api/tasks', { data: { prompt, cwd: '/tmp' } });
  expect(res.ok(), await res.text()).toBe(true);
  return (await res.json()).id as string;
}

async function setProjectId(request: APIRequestContext, taskId: string, projectId: string) {
  const res = await request.post('/api/test/set-project-id', { data: { taskId, projectId } });
  expect(res.ok()).toBe(true);
}

test.describe('labelled navigation (#3561 slice 5a)', () => {
  test.beforeEach(async ({ request }) => {
    await resetServer(request);
  });

  test('unified 52 px icon rail and fleet drawer at 1280 px and under 1280 px', async ({ page, request }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await expect(page.locator('.health-dot-connected')).toBeVisible({ timeout: 10000 });

    const waitingId = await launch(request, 'Nav waiting task');
    const waitingTmux = await getTmuxNameForPrompt(request, 'Nav waiting task');
    await injectSessionStart(request, waitingTmux);
    await injectStopEvent(request, waitingTmux, 'Should I open the PR now?');
    await setProjectId(request, waitingId, 'github.com/org/waiting');

    const workingId = await launch(request, 'Nav working task');
    const workingTmux = await getTmuxNameForPrompt(request, 'Nav working task');
    await injectSessionStart(request, workingTmux);
    await injectToolUse(request, workingTmux);
    await setProjectId(request, workingId, 'github.com/org/working');

    const finishedId = await launch(request, 'Nav finished task');
    const finishedTmux = await getTmuxNameForPrompt(request, 'Nav finished task');
    await injectSessionStart(request, finishedTmux);
    await setProjectId(request, finishedId, 'github.com/org/idle');
    expect((await request.post(`/api/test/complete-task/${finishedId}`)).ok()).toBe(true);

    await expect(page.locator('.finding-card')).toHaveCount(1, { timeout: 15000 });
    expect((await request.post('/api/test/broadcast-project-summaries')).ok()).toBe(true);

    // Round 3 Wave 1 (I-01, b34ead23b): All Projects now uses the compact 52 px
    // icon rail (`labelled={false}`) paired with FleetOverviewDrawer at >= 1280 px.
    const nav = page.getByTestId('project-sidebar');
    await expect(nav).toBeVisible({ timeout: 5000 });
    await expect(nav).toHaveAttribute('aria-label', 'Projects');
    await expect.poll(async () => Math.round((await nav.boundingBox())?.width ?? 0)).toBe(52);
    await expect(page.getByTestId('fleet-overview-drawer')).toBeVisible();

    // Labelled queue rows stay hidden in the compact icon rail; live section
    // counts are still reflected in the list and FleetOverviewDrawer.
    await expect(page.getByTestId('nav-queue-needs-you')).toBeHidden();
    await expect(page.getByTestId('nav-queue-working')).toBeHidden();
    await expect(page.getByTestId('nav-queue-finished')).toBeHidden();
    await expect(page.getByTestId('nav-queue-scheduled')).toBeHidden();
    await expect(page.getByTestId('fleet-needs-you-link')).toHaveText('1');
    await expect(page.locator('.healthy-row')).toHaveCount(1);

    // Every project renders as a monogram icon; idle projects and the idle
    // toggle are no longer gated behind the removed labelled layout.
    const waiting = page.getByTestId('project-icon-github.com/org/waiting');
    await expect(waiting.locator('.project-nav-name')).toBeHidden();
    await expect(waiting.locator('.project-icon-letter')).toBeVisible();
    await expect(waiting.locator('.project-icon-badge.anomaly')).toHaveText('1');
    await expect(page.getByTestId('project-icon-all').locator('.project-nav-name')).toBeHidden();
    const idle = page.getByTestId('project-icon-github.com/org/idle');
    await expect(idle).toBeVisible();
    await expect(page.getByTestId('project-nav-idle-toggle')).toBeHidden();

    // Finished stays collapsed by default and expands from its section header.
    await expect(page.locator('.completed-section .completed-row')).toHaveCount(0);
    const completedHeader = page.locator('.completed-section .section-header');
    await expect(completedHeader).toContainText('Finished');
    await expect(completedHeader).toContainText('1');
    await completedHeader.click();
    await expect(page.locator('.completed-section .completed-row')).toHaveCount(1);

    // Selecting a project swaps FleetOverviewDrawer for ProjectDetailDrawer
    // while keeping the 52 px rail geometry identical.
    await waiting.click();
    await expect(page.getByTestId('project-detail-drawer')).toBeVisible();
    await expect(page.getByTestId('fleet-overview-drawer')).toHaveCount(0);
    await expect.poll(async () => Math.round((await nav.boundingBox())?.width ?? 0)).toBe(52);
    await page.getByTestId('project-icon-all').click();
    await expect(page.getByTestId('project-detail-drawer')).toHaveCount(0);
    await expect(page.getByTestId('fleet-overview-drawer')).toBeVisible();
    await expect.poll(async () => Math.round((await nav.boundingBox())?.width ?? 0)).toBe(52);

    // Under 1280 px the rail remains the same 52 px monogram column.
    await page.setViewportSize({ width: 1279, height: 800 });
    await expect.poll(async () => Math.round((await nav.boundingBox())?.width ?? 0)).toBe(52);
    await expect(page.getByTestId('nav-queue-needs-you')).toBeHidden();
    await expect(waiting.locator('.project-nav-name')).toBeHidden();
    await expect(waiting.locator('.project-icon-letter')).toBeVisible();
    await expect(idle).toBeVisible();
    await expect(page.getByTestId('project-nav-idle-toggle')).toBeHidden();
  });

  test('a saved wide findings panel cannot squeeze the reading pane under the unified icon rail and drawer', async ({ page, request }) => {
    // 720 px is the widest the divider allows. Even with the 52 px icon rail
    // (Round 3 Wave 1 I-01, b34ead23b), PrimaryRail + FleetOverviewDrawer share
    // the row, so the reading pane must still keep its >= 420 px floor.
    await page.addInitScript(() => window.localStorage.setItem('kookr:dashboardFindingsWidth', '720'));
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/');
    await expect(page.locator('.health-dot-connected')).toBeVisible({ timeout: 10000 });

    const id = await launch(request, 'Nav width task');
    const tmux = await getTmuxNameForPrompt(request, 'Nav width task');
    await injectSessionStart(request, tmux);
    await injectToolUse(request, tmux);
    await setProjectId(request, id, 'github.com/org/width');
    expect((await request.post('/api/test/broadcast-project-summaries')).ok()).toBe(true);

    const nav = page.getByTestId('project-sidebar');
    await expect.poll(async () => Math.round((await nav.boundingBox())?.width ?? 0)).toBe(52);
    await expect(page.getByTestId('fleet-overview-drawer')).toBeVisible();
    await page.locator('.healthy-row').first().click();
    const pane = page.locator('.detail-panel');
    await expect(pane).toBeVisible();
    await expect.poll(async () => Math.round((await pane.boundingBox())?.width ?? 0)).toBeGreaterThanOrEqual(420);
    const resizer = page.getByTestId('findings-resizer');
    await resizer.focus();
    await page.keyboard.press('End');
    await expect.poll(async () => Math.round((await pane.boundingBox())?.width ?? 0)).toBeGreaterThanOrEqual(420);
    expect(Number(await resizer.getAttribute('aria-valuemax'))).toBeLessThanOrEqual(640);
  });
});
