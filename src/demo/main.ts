#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DEMO_MODEL } from '../engine/config/config.js';
import { DockerProvider } from '../sandbox/docker.js';
import { userModels } from '../server/models.js';
import { startServer, stopOnSignal } from '../server/start.js';
import { startLocalGitHub } from './local-github.js';
import { createScriptedModel } from './scripted-model.js';

/**
 * 演示模式的后台：GitHub 是本机模拟的，点一下就能登录，可以使用不花钱的模拟模型。
 * 只监听本机。由 scripts/cloud-dev.mjs --demo 启动，每次都从干净的状态开始。
 */
const { DATABASE_URL, PORT, DEMO_DIR, DEMO_SOURCE, SANDBOX_NAMESPACE = 'crewdev-demo' } = process.env;
if (!DATABASE_URL || !PORT || !DEMO_DIR || !DEMO_SOURCE) throw new Error('请使用 node scripts/cloud-dev.mjs --demo 启动');
process.umask(0o077);

const repo = join(DEMO_DIR, 'repo');
rmSync(DEMO_DIR, { recursive: true, force: true });
mkdirSync(DEMO_DIR, { recursive: true });
cpSync(DEMO_SOURCE, repo, { recursive: true });
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=demo', '-c', 'user.email=demo@example.invalid', '-c', 'commit.gpgSign=false', ...args], { cwd: repo });
git('init', '--quiet', '--initial-branch', 'main');
git('add', '--all');
git('commit', '--quiet', '--message', '初始版本');

const github = await startLocalGitHub('demo');
github.repositories.push({ id: 1, installation: 1, fullName: 'demo/slugify', path: repo, access: { demo: 'admin' } });

const provider = new DockerProvider({ image: 'crewdev-sandbox:dev', namespace: SANDBOX_NAMESPACE, memoryMb: 2048, cpus: 2, pids: 512, allowUnenforcedLimits: true });
const { stop } = await startServer(
  {
    databaseUrl: DATABASE_URL,
    masterKey: randomBytes(32),
    publicUrl: `http://localhost:${PORT}`,
    port: Number(PORT),
    host: '127.0.0.1',
    dataDir: join(DEMO_DIR, 'data'),
    concurrency: 2,
    parkAfterMs: 7 * 86_400_000,
    registration: { mode: 'closed', allowedLogins: ['demo'] },
    installUrl: `http://localhost:${PORT}/settings`,
    github: github.options,
    provider,
    secrets: [],
  },
  { role: 'all', demo: { resolveModel: keys => (role, model) => (model === DEMO_MODEL ? createScriptedModel(role) : userModels(keys)(role, model)) } },
);
stopOnSignal(async () => {
  await stop();
  await github.close();
  // 演示数据不保留，沙箱也一并清理。
  for (const { id } of await provider.list({})) await (await provider.attach(id)).destroy();
  await provider.shutdown();
});
