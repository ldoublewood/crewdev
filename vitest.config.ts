import { defineConfig } from 'vitest/config';

export default defineConfig({
  cacheDir: 'out/.vite',
  test: { include: ['test/**/*.test.ts'], testTimeout: 20_000 },
});
