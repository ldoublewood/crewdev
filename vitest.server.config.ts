import { defineConfig } from 'vitest/config';

// 后台测试要用 PostgreSQL 和 Docker 沙箱，与普通测试分开运行。每个文件有自己的数据库，可以同时跑。
export default defineConfig({
  cacheDir: 'out/.vite-server',
  test: { include: ['test-server/**/*.test.ts'], globalSetup: 'test-server/postgres.ts', testTimeout: 90_000, hookTimeout: 90_000 },
});
