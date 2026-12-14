import { test, expect } from '@playwright/test';

const password = process.env.JCODE_MOBILE_E2E_PASSWORD;

async function unlock(page) {
  await page.goto('/');
  await expect(page.locator('#login')).toBeVisible();
  await page.locator('#password').fill(password);
  await page.getByRole('button', { name: 'Unlock' }).click();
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

test('thoughts and tool steps collapse into one expandable activity block', async ({ page }) => {
  await unlock(page);
  await openSession(page);
  const activity = page.locator('details.activity');
  await expect(activity).toHaveCount(1);
  await expect(activity).not.toHaveAttribute('open', '');
  await expect(activity.locator('summary')).toContainText('1 tool');
  await expect(page.locator('.step-output')).toHaveCount(0);
  await activity.locator('summary').click();
  await expect(activity.locator('.step-thought')).toContainText('Checking the test results');
  await activity.locator('details.step-tool summary').click();
  await expect(page.locator('.step-output')).toContainText('all 44 tests passed');
  // The final answer stays outside the collapsed block.
  await expect(page.locator('.msg-answer')).toContainText('Results');
});

test('model controls and usage open as a dialog', async ({ page }) => {
  await unlock(page);
  await openSession(page);
  await expect(page.locator('#model-summary')).toHaveText('gpt-e2e');
  await expect(page.locator('#model-controls')).toBeHidden();
  await page.locator('#model-trigger').click();
  await expect(page.locator('#model-controls')).toBeVisible();
  await expect(page.locator('#usage-model')).toContainText('gpt-e2e');
  await page.locator('#model-filter').fill('Claude');
  await expect(page.locator('#model-select option[value="anthropic/claude-e2e"]')).toHaveCount(1);
  await expect(page.locator('#model-accounts')).toContainText('e2e-account');
  await page.locator('#model-controls [data-close]').click();
  await expect(page.locator('#model-controls')).toBeHidden();
});

test('slash commands open the plan and files panels', async ({ page }) => {
  await unlock(page);
  await openSession(page);
  await page.locator('#prompt').fill('/pl');
  await expect(page.locator('#command-suggestions')).toContainText('/plan');
  await page.locator('#command-suggestions .suggestion').first().click();
  await expect(page.locator('#todos-dialog')).toBeVisible();
  await expect(page.locator('#todos-body')).toContainText('Verify on a phone');
  await page.locator('#todos-dialog [data-close]').click();

  await page.locator('#session-menu').click();
  await expect(page.locator('#sheet-dialog')).toBeVisible();
  await page.locator('#sheet-body').getByText('Files', { exact: true }).click();
  await expect(page.locator('#files-dialog')).toBeVisible();
  await page.locator('#files-results').getByText('src/server.mjs').click();
  await expect(page.locator('#file-content')).toContainText('contents of src/server.mjs');
});

test('Enter inserts a newline on touch devices and the button sends', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'Enter sends by default on desktop.');
  await unlock(page);
  await openSession(page);
  const prompt = page.locator('#prompt');
  await prompt.fill('first line');
  await prompt.press('Enter');
  await prompt.pressSequentially('second line');
  await expect(prompt).toHaveValue('first line\nsecond line');
  await page.locator('#send').click();
  await expect(prompt).toHaveValue('');
  await expect(page.locator('.msg-user').last()).toContainText('second line');
});

test('attachments and in-site back navigation work on touch layouts', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'The compact back button is a mobile-only control.');
  await unlock(page);
  await openSession(page);
  await page.locator('#file-upload').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('mobile test') });
  await expect(page.locator('#attachment-list')).toContainText('notes.txt');
  await page.locator('#file-upload').setInputFiles({ name: `Screenshot_2026-12-12-02-06-07-71_${'9d48929881e2a40cef9ed38139a5cbca'.repeat(2)}.jpg`, mimeType: 'image/jpeg', buffer: Buffer.from('x') });
  const viewport = page.viewportSize();
  const composer = await page.locator('#composer').boundingBox();
  expect(composer.x + composer.width).toBeLessThanOrEqual(viewport.width);
  const send = await page.locator('#send').boundingBox();
  expect(send.x + send.width).toBeLessThanOrEqual(viewport.width);
  await page.locator('#back').click();
  await expect(page.locator('#session-list')).toBeVisible();
  await expect(page.locator('#app')).not.toHaveClass(/in-chat/);
});

test('mermaid fences render as diagrams and keep the source copyable', async ({ page }) => {
  await unlock(page);
  await openSession(page);
  const blocks = page.locator('.diagram-block');
  await expect(blocks).toHaveCount(2);
  const good = blocks.first();
  const img = good.locator('.mermaid-diagram img');
  await expect(img).toBeVisible();
  await expect.poll(() => img.evaluate((node) => node.naturalWidth)).toBeGreaterThan(50);
  await expect(good.locator('pre.markdown-code')).toBeHidden();
  await good.getByRole('button', { name: 'Code' }).click();
  await expect(good.locator('pre.markdown-code')).toContainText('flowchart TD');
  await expect(good.locator('.mermaid-diagram')).toBeHidden();
  await good.getByRole('button', { name: 'Diagram' }).click();
  await expect(img).toBeVisible();
  await expect(good.getByRole('button', { name: 'Copy' })).toBeVisible();

  const broken = blocks.nth(1);
  await expect(broken).toHaveClass(/diagram-failed/);
  await expect(broken.locator('pre.markdown-code')).toContainText('broken');
  await expect(broken.locator('.code-head')).toContainText('could not render');

  await img.click();
  await expect(page.locator('.image-viewer img')).toBeVisible();
  await page.locator('.image-viewer').click();
  await expect(page.locator('.image-viewer')).toHaveCount(0);
});

test('Back closes the image viewer and stays in the chat', async ({ page }) => {
  await unlock(page);
  await openSession(page);
  const img = page.locator('.diagram-block').first().locator('.mermaid-diagram img');
  await expect.poll(() => img.evaluate((node) => node.naturalWidth)).toBeGreaterThan(50);

  await img.click();
  await expect(page.locator('.image-viewer')).toBeVisible();
  await page.goBack();
  await expect(page.locator('.image-viewer')).toHaveCount(0);
  await expect(page.locator('#app')).toHaveClass(/in-chat/);
  await expect(page.locator('#session-title')).toHaveText('Mobile E2E');

  // Closing by tap must not leave an extra entry: one Back then returns to the list.
  await img.click();
  await page.locator('.image-viewer').click();
  await expect(page.locator('.image-viewer')).toHaveCount(0);
  await expect(page.locator('#app')).toHaveClass(/in-chat/);
  await page.goBack();
  await expect(page.locator('#app')).not.toHaveClass(/in-chat/);
});
