import { defineConfig } from 'vitest/config';

export default defineConfig({
  // The worker has no CSS. An empty config stops Vite from loading the app's
  // postcss.config.js from the repository root.
  css: { postcss: {} },
  test: {
    include: ['src/**/*.test.ts'],
  },
});
