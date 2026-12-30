import {defineConfig} from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e-server',
  outputDir: './test-results/server',
  workers: 1,
  timeout: 60000,
  expect: {timeout: 8000},
  use: {
    actionTimeout: 8000,
    baseURL: 'http://127.0.0.1:4176',
    browserName: 'chromium',
    trace: 'off',
    screenshot: 'off',
    video: 'off',
    reducedMotion: 'reduce',
  },
  webServer: {
    command: 'npx vite preview --host 127.0.0.1 --port 4176 --strictPort --outDir "$BOTX_TEST_DIST"',
    wait: {stdout: /Local:\s+http:\/\/127\.0\.0\.1:4176\//},
    reuseExistingServer: false,
  },
});
