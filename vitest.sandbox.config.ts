import { defineConfig } from 'vitest/config';

// 沙箱测试要用到 Docker 或 E2B，与普通测试分开，手动运行。
export default defineConfig({
  cacheDir: 'out/.vite-sandbox',
  test: { include: ['test-sandbox/**/*.test.ts'], testTimeout: 90_000, hookTimeout: 90_000, fileParallelism: false },
});
