import { defineConfig, devices } from '@playwright/test';

const port = Number(process.env.JCODE_MOBILE_E2E_PORT || 4174);
const password = process.env.JCODE_MOBILE_E2E_PASSWORD;
if (!password) throw new Error('Set JCODE_MOBILE_E2E_PASSWORD before running E2E tests.');

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.mjs',
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  globalTimeout: 15 * 60 * 1000,
  timeout: 45_000,
  reporter: process.env.CI ? [['line'], ['html', { outputFolder: 'playwright-report', open: 'never' }]] : 'list',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure'
  },
  projects: [
    { name: 'desktop-chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'android-chromium', use: { ...devices['Pixel 7'] } },
    { name: 'iphone-webkit', use: { ...devices['iPhone 13'] } }
  ],
  webServer: {
    command: 'node scripts/e2e-server.mjs',
    url: `http://127.0.0.1:${port}/healthz`,
    env: {
      JCODE_MOBILE_E2E_PASSWORD: password,
      JCODE_MOBILE_E2E_PORT: String(port)
    },
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 1_000 }
  }
});
