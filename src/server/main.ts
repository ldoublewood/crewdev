#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { PostgresStore } from '@mastra/pg';
import { Accounts } from './accounts.js';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { Database } from './database.js';
import { GitHub } from './github.js';
import { KeyVault } from './key-vault.js';
import { createSecretFilter } from './redact.js';
import { Worker } from './worker.js';

/** 用法：server [all|api|worker]。接口和工作进程可以分开运行、分别重启。 */
const role = process.argv[2] ?? 'all';
if (!['all', 'api', 'worker'].includes(role)) {
  console.error('用法：server [all|api|worker]');
  process.exit(2);
}

process.umask(0o077);
const config = loadConfig();
const filter = createSecretFilter(config.secrets);
const log = (message: string) => console.error(`${new Date().toISOString()} ${filter(message)}`);

const db = new Database(config.databaseUrl);
await db.migrate();
const github = new GitHub(config.github);
const vault = new KeyVault(config.masterKey);
const closers: (() => Promise<void>)[] = [];

if (role !== 'worker') {
  // 编译后本文件在 out/dist/server，网页在 out/web。
  const built = join(import.meta.dirname, '..', '..', 'web');
  const webDir = existsSync(join(built, 'index.html')) ? built : undefined;
  if (!webDir) log('没有找到编译好的网页，只提供接口');
  const app = createApp({ db, accounts: new Accounts(db, config.registration), github, vault, publicUrl: config.publicUrl, installUrl: config.installUrl, webDir, log });
  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, info => log(`接口已启动：${info.address}:${info.port}`));
  closers.push(() => new Promise(done => server.close(() => done())));
}
if (role !== 'api') {
  const progress = new PostgresStore({ id: 'crewdev', pool: db.pool, schemaName: 'mastra' });
  await progress.init();
  const worker = new Worker({ db, progress, github, vault, provider: config.provider, dataDir: config.dataDir, concurrency: config.concurrency, parkAfterMs: config.parkAfterMs, secrets: config.secrets, log });
  worker.start();
  log(`工作进程已启动，使用 ${config.provider.name} 沙箱，同时处理 ${config.concurrency} 个任务`);
  closers.push(() => worker.stop());
}

const shutdown = async () => {
  log('正在停止，保存进度……');
  await Promise.all(closers.map(close => close()));
  await db.close();
  process.exit(0);
};
process.once('SIGTERM', () => void shutdown());
process.once('SIGINT', () => void shutdown());
