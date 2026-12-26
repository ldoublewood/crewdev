import { defineConfig } from 'vitest/config';

// 会调用真实模型并产生费用，只能手动运行，而且必须设置 CREW_SPEND_MONEY=1。
export default defineConfig({
  cacheDir: 'out/.vite-live',
  test: { include: ['test-live/**/*.test.ts'], globalSetup: 'test-server/postgres.ts', testTimeout: 900_000, hookTimeout: 90_000, silent: false, disableConsoleIntercept: true },
});
