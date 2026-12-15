import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Dev API proxy: set VITE_DEV_API_TARGET in a local .env (gitignored)
// to the staging deployment origin when testing against the real
// backend. No default — an environment URL must never be committed.
const apiTarget = process.env.VITE_DEV_API_TARGET || '';

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
  server: apiTarget
    ? {
        proxy: {
          '/api': {
            target: apiTarget,
            changeOrigin: true,
          },
        },
      }
    : undefined,
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/tests/setup.js'],
  },
});
