import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'test/e2e',
  timeout: 30_000,
  workers: 1, // one server, shared state (the inbox test changes it)
  // PW_CHANNEL=chrome uses an installed Chrome instead of downloading Playwright's browser.
  use: { baseURL: 'http://127.0.0.1:4871', channel: process.env.PW_CHANNEL || undefined },
  webServer: {
    command: 'node test/e2e/serve.ts',
    url: 'http://127.0.0.1:4871/api/ready', // 503 until the fixture history has been read
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
