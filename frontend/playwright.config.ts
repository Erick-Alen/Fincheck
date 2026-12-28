import { defineConfig, devices } from '@playwright/test';

const e2eDbUrl =
  process.env.TEST_DATABASE_URL ||
  process.env.DATABASE_URL ||
  'postgresql://fincheck@127.0.0.1:55439/postgres?schema=expense_chat_test';

const slowMo = Number(process.env.PLAYWRIGHT_SLOW_MO ?? 0);
const videoMode =
  (process.env.PLAYWRIGHT_VIDEO as 'on' | 'off' | 'retain-on-failure' | 'on-first-retry' | undefined) ??
  'retain-on-failure';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: 'http://127.0.0.1:4173',
    video: videoMode,
    screenshot: 'only-on-failure',
    trace: 'on-first-retry',
    launchOptions: {
      slowMo,
    },
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: [
    {
      command: 'npm --prefix ../api run e2e:server',
      url: 'http://127.0.0.1:5055/auth/providers',
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
      env: {
        ...process.env,
        DATABASE_URL: e2eDbUrl,
        E2E_API_PORT: '5055',
      },
    },
    {
      command: 'npx vite --host 127.0.0.1 --port 4173',
      url: 'http://127.0.0.1:4173/login',
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
      env: {
        ...process.env,
        VITE_API_URL: 'http://127.0.0.1:5055',
      },
    },
  ],
});
