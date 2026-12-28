import react from '@vitejs/plugin-react';
import {defineConfig} from 'vitest/config';

export default defineConfig({
  base: './',
  plugins: [react()],
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {name: 'vendor', test: /[\\/]node_modules[\\/]/, priority: 2},
            {name: 'data', test: /[\\/]src[\\/]shared[\\/]data[\\/]/, priority: 1},
          ],
        },
      },
    },
  },
  ...(process.env.BOTX_E2E_PREVIEW === '1' ? {preview: {
    proxy: Object.fromEntries(['/api', '/oauth', '/mcp', '/.well-known'].map((path: string) => [path, 'http://127.0.0.1:18093'])),
  }} : {}),
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['./src/test/setup.ts'],
  },
});
