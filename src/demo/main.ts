import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { createServer, request as forward } from 'node:http';
import { join } from 'node:path';
import pg from 'pg';
import { DEMO_MODEL } from '../engine/config/config.js';
import { DockerProvider } from '../sandbox/docker.js';
import { platformModels } from '../server/models.js';
import { startServer, stopOnSignal } from '../server/start.js';
import { startLocalGitHub } from './local-github.js';
import { createScriptedModel } from './scripted-model.js';

/**
 * 演示模式：GitHub 是本机模拟的，点一下就能登录，可以使用不花钱的模拟模型。
 * 使用单独的数据库、目录和沙箱名称，每次都从干净的状态开始，不影响正式使用的数据。
 */
const DATABASE = 'crewdev_demo';
const GITHUB_PATH = '/demo-github';
const { DATABASE_URL, DATA_DIR = '', PORT = '8787', HOST = '127.0.0.1', SANDBOX_NAMESPACE = 'crewdev', SANDBOX_IMAGE = 'crewdev-sandbox:dev', PLATFORM_DEEPSEEK_API_KEY: modelKey } = process.env;
delete process.env['PLATFORM_DEEPSEEK_API_KEY'];
if (!DATABASE_URL || !DATA_DIR.startsWith('/')) throw new Error('演示模式需要 DATABASE_URL 和 DATA_DIR');
// 浏览器按主机名区分登录状态。固定用 localhost，不会和正式使用的 127.0.0.1 互相影响。
const publicUrl = `http://localhost:${PORT}`;

const admin = new pg.Client({ connectionString: DATABASE_URL });
await admin.connect();
await admin.query(`drop database if exists ${DATABASE} with (force)`);
await admin.query(`create database ${DATABASE}`);
await admin.end();
const databaseUrl = new URL(DATABASE_URL);
databaseUrl.pathname = `/${DATABASE}`;

const dir = join(DATA_DIR, 'demo');
const repo = join(dir, 'repo');
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
cpSync(join(import.meta.dirname, '../../../examples/1-slugify/repo'), repo, { recursive: true });
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=demo', '-c', 'user.email=demo@example.invalid', '-c', 'commit.gpgSign=false', ...args], { cwd: repo });
git('init', '--quiet', '--initial-branch', 'main');
git('add', '--all');
git('commit', '--quiet', '--message', '初始版本');

const github = await startLocalGitHub('demo', publicUrl + GITHUB_PATH);
github.repositories.push({ id: 1, installation: 1, fullName: 'demo/slugify', path: repo, access: { demo: 'admin' } });

const provider = new DockerProvider({ image: SANDBOX_IMAGE, namespace: `${SANDBOX_NAMESPACE}-demo`, memoryMb: 2048, cpus: 2, pids: 512, allowUnenforcedLimits: true });
const APP_PORT = Number(PORT) + 1;
const { stop } = await startServer(
  {
    databaseUrl: databaseUrl.href,
    // 填写了密钥时，演示里也可以选用真实模型
    modelKeys: new Map(modelKey ? [['deepseek', modelKey]] : []),
    defaultQuota: 1,
    publicUrl,
    port: APP_PORT,
    host: '127.0.0.1',
    dataDir: join(dir, 'data'),
    concurrency: 2,
    parkAfterMs: 7 * 86_400_000,
    registration: { mode: 'closed', allowedLogins: ['demo'] },
    installUrl: `${publicUrl}/settings`,
    github: github.options,
    provider,
    secrets: modelKey ? [modelKey] : [],
  },
  { role: 'all', demo: { resolveModel: keys => (role, model) => (model === DEMO_MODEL ? createScriptedModel(role) : platformModels(keys)(role, model)) } },
);

// 模拟的 GitHub 和后台共用一个端口，这样只需要开放一个。
const entrance = createServer((request, response) => {
  const toGitHub = request.url?.startsWith(`${GITHUB_PATH}/`);
  const target = toGitHub ? new URL(github.address) : new URL(`http://127.0.0.1:${APP_PORT}`);
  const path = toGitHub ? request.url!.slice(GITHUB_PATH.length) : request.url;
  const upstream = forward({ hostname: target.hostname, port: target.port, path, method: request.method, headers: request.headers }, reply => {
    response.writeHead(reply.statusCode ?? 502, reply.headers);
    reply.pipe(response);
  });
  upstream.on('error', () => (response.headersSent ? response.destroy() : response.writeHead(502).end()));
  response.on('close', () => upstream.destroy());
  request.pipe(upstream);
});
await new Promise<void>(done => entrance.listen(Number(PORT), HOST, done));
console.error(`\n演示模式已启动，请在浏览器中打开 ${publicUrl}\n`);

stopOnSignal(async () => {
  entrance.close();
  entrance.closeAllConnections();
  await stop();
  await github.close();
  // 演示用过的沙箱全部清理。
  for (const { id } of await provider.list({})) await (await provider.attach(id)).destroy();
  await provider.shutdown();
});
