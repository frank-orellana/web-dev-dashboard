import { defineConfig, devices } from '@playwright/test';
import { BASE_URL } from './e2e/paths.ts';

// Browser tests against the built UI (dist/) served by the real standalone server. `pnpm test:ui` builds first.
export default defineConfig({
  testDir: 'e2e',
  testMatch: '*.spec.ts',
  // The tests share one dashboard, so they run one at a time and in file order.
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: BASE_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'node e2e/serve.ts',
    url: `${BASE_URL}/dashboard-api/health`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
