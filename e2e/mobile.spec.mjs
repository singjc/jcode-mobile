import { test, expect } from '@playwright/test';

const password = process.env.JCODE_MOBILE_E2E_PASSWORD;

async function unlock(page) {
  await page.goto('/');
  await expect(page.locator('#login')).toBeVisible();
  await page.locator('#password').fill(password);
  await page.getByRole('button', { name: /Unlock dashboard/ }).click();
  await expect(page.locator('#session-list')).toBeVisible();
}

async function openSession(page) {
  await page.getByRole('button', { name: 'Open Mobile E2E' }).click();
  await expect(page.locator('#session-title')).toHaveText('Mobile E2E');
  await expect(page.locator('#transcript')).toContainText('Results');
}

test('login persists and the mobile session renders Markdown tables', async ({ page }) => {
  await unlock(page);
  await openSession(page);
  await expect(page.locator('.markdown-table-wrap')).toBeVisible();
  await expect(page.locator('.markdown-table')).toContainText('Mobile layout');

  await page.reload();
  await expect(page.locator('#session-title')).toHaveText('Mobile E2E');
  await expect(page.locator('.markdown-table-wrap')).toBeVisible();
});

test('Usage and Model controls stay compact and open as modal dialogs', async ({ page }) => {
  await unlock(page);
  await openSession(page);
  await expect(page.locator('#usage-trigger')).toBeVisible();
  await expect(page.locator('#model-trigger')).toBeVisible();
  await expect(page.locator('#usage-panel')).toBeHidden();
  await expect(page.locator('#model-controls')).toBeHidden();

  await page.locator('#usage-trigger').click();
  await expect(page.locator('#usage-panel')).toBeVisible();
  await expect(page.locator('#usage-panel')).toContainText('gpt-e2e');
  await page.locator('#usage-close').click();
  await expect(page.locator('#usage-panel')).toBeHidden();

  await page.locator('#model-trigger').click();
  await expect(page.locator('#model-controls')).toBeVisible();
  await page.locator('#model-filter').fill('Claude');
  await expect(page.locator('#model-select option[value="anthropic/claude-e2e"]')).toHaveCount(1);
  await expect(page.locator('#model-account-note')).toContainText('e2e-account');
  await page.locator('#model-close').click();
  await expect(page.locator('#model-controls')).toBeHidden();
});

test('attachments and in-site back navigation work on touch layouts', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'The compact back button is a mobile-only control.');
  await unlock(page);
  await openSession(page);
  await page.locator('#file-upload').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('mobile test') });
  await expect(page.locator('#attachment-list')).toContainText('notes.txt');
  await page.locator('#back').click();
  await expect(page.locator('#session-list')).toBeVisible();
  await expect(page.locator('#app')).not.toHaveClass(/in-chat/);
});
