import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { PostgresStore } from '@mastra/pg';
import { Accounts } from './accounts.js';
import { createApp } from './app.js';
import type { ServerConfig } from './config.js';
import { Database } from './database.js';
import { GitHub } from './github.js';
import { DEMO_MODEL } from '../engine/config/config.js';
import { availableModels } from './models.js';
import { createSecretFilter } from './redact.js';
import { Worker, type WorkerOptions } from './worker.js';

export interface StartOptions {
  /** 接口和工作进程可以分开运行、分别重启。 */
  role: 'all' | 'api' | 'worker';
  /** 演示模式：可以选用不需要密钥的模拟模型。只有演示入口会设置。 */
  demo?: { resolveModel: NonNullable<WorkerOptions['resolveModel']> };
}

/** 启动后台。返回的 stop 会保存进度、交还任务，然后关闭。 */
export async function startServer(config: ServerConfig, { role, demo }: StartOptions): Promise<{ stop: () => Promise<void> }> {
  const filter = createSecretFilter(config.secrets);
  const log = (message: string) => console.error(`${new Date().toISOString()} ${filter(message)}`);
  const db = new Database(config.databaseUrl);
  await db.migrate();
  const github = new GitHub(config.github);
  const models = [...availableModels(config.modelKeys), ...(demo ? [DEMO_MODEL] : [])];
  if (models.length === 0) log('没有配置 PLATFORM_DEEPSEEK_API_KEY，用户还不能新建任务');
  const closers: (() => Promise<void>)[] = [];

  if (role !== 'worker') {
    // 编译后本文件在 dist/server，网页在与 dist 同级的 web。
    const built = join(import.meta.dirname, '..', '..', 'web');
    const webDir = existsSync(join(built, 'index.html')) ? built : undefined;
    if (!webDir) log('没有找到编译好的网页，只提供接口');
    const app = createApp({ db, accounts: new Accounts(db, config.registration), github, models, defaultQuota: config.defaultQuota, publicUrl: config.publicUrl, installUrl: config.installUrl, webDir, demo: demo !== undefined, log });
    const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, info => log(`接口已启动：${info.address}:${info.port}`));
    closers.push(() => new Promise(done => server.close(() => done())));
  }
  if (role !== 'api') {
    const progress = new PostgresStore({ id: 'crewdev', pool: db.pool, schemaName: 'mastra' });
    await progress.init();
    const worker = new Worker({ db, progress, github, modelKeys: config.modelKeys, defaultQuota: config.defaultQuota, provider: config.provider, dataDir: config.dataDir, concurrency: config.concurrency, parkAfterMs: config.parkAfterMs, secrets: config.secrets, log, resolveModel: demo?.resolveModel });
    worker.start();
    log(`工作进程已启动，使用 ${config.provider.name} 沙箱，同时处理 ${config.concurrency} 个任务`);
    closers.push(() => worker.stop());
  }
  return {
    stop: async () => {
      log('正在停止，保存进度……');
      await Promise.all(closers.map(close => close()));
      await db.close();
    },
  };
}

/** 收到停止信号后安全退出。 */
export function stopOnSignal(stop: () => Promise<void>): void {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void stop().then(() => process.exit(0)));
}
