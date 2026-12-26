// 在本机启动云端版，供开发者自己试用。第一次运行时询问 GitHub App 的信息，之后直接启动：
//   node scripts/cloud-dev.mjs [--app-id 编号] [--client-id 编号]
// 密钥只保存在 .env.cloud（只有你自己能读，已被 Git 忽略）。数据库是一个本机 Docker 容器。
import { execFileSync, spawn } from 'node:child_process';
import { createSign, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import * as p from '@clack/prompts';

const root = join(import.meta.dirname, '..');
const envFile = process.env.CREW_ENV_FILE ?? join(root, '.env.cloud');
const DATABASE = process.env.CREW_DEV_DATABASE ?? 'crewdev-dev-pg';
const PORT = process.env.PORT ?? '8787';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function stop(message) {
  p.log.error(message);
  process.exit(1);
}

function answer(value) {
  if (p.isCancel(value)) process.exit(130);
  return value.trim();
}

/** 用私钥向 GitHub 查询 App 的名称和所有者，同时确认私钥和 App ID 是配对的。 */
async function readApp(appId, privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: now - 60, exp: now + 300, iss: appId })}`;
  const token = `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(privateKey, 'base64url')}`;
  const response = await fetch('https://api.github.com/app', { headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'user-agent': 'crewdev' }, signal: AbortSignal.timeout(20_000) }).catch(() => stop('连不上 GitHub，请检查网络后重试。'));
  if (response.status === 401 || response.status === 404) stop('GitHub 不接受这个私钥，请确认 App ID 和 .pem 文件属于同一个 App。');
  if (!response.ok) stop(`GitHub 返回 ${response.status}，请稍后重试。`);
  return response.json();
}

async function configure() {
  const { values } = parseArgs({ options: { 'app-id': { type: 'string' }, 'client-id': { type: 'string' } } });
  if (!process.stdin.isTTY) stop('第一次运行需要填写信息，请在交互式终端里运行。');
  p.intro('配置本机的云端版');
  const required = text => (text?.trim() ? undefined : '不能为空');
  const appId = values['app-id'] ?? answer(await p.text({ message: 'App ID', validate: required }));
  const clientId = values['client-id'] ?? answer(await p.text({ message: 'Client ID', validate: required }));
  const expand = text => resolve(text.trim().replace(/^['"]|['"]$/g, '').replace(/^~(?=\/)/, homedir()));
  const keyFile = expand(answer(await p.text({
    message: '私钥 .pem 文件的完整路径',
    validate: text => (text?.trim() && existsSync(expand(text)) && readFileSync(expand(text), 'utf8').includes('PRIVATE KEY') ? undefined : '找不到这个文件，或者它不是私钥'),
  })));
  const secret = answer(await p.password({ message: 'Client secret（输入时不显示）', validate: required }));
  const app = await readApp(appId, readFileSync(keyFile, 'utf8'));
  p.log.success(`已连接 App：${app.name}，所有者 ${app.owner.login}`);
  const wanted = { contents: 'write', pull_requests: 'write', metadata: 'read' };
  for (const [name, level] of Object.entries(wanted)) if (app.permissions[name] !== level) p.log.warn(`权限 ${name} 应为 ${level}，现在是 ${app.permissions[name] ?? '无'}。请在 App 的 Permissions 页面修改，并在安装页面接受新权限。`);
  for (const name of Object.keys(app.permissions)) if (!(name in wanted)) p.log.warn(`多出了不需要的权限 ${name}，建议在 App 的 Permissions 页面去掉。`);
  const settings = {
    GITHUB_APP_SLUG: app.slug,
    GITHUB_APP_ID: appId,
    GITHUB_CLIENT_ID: clientId,
    GITHUB_CLIENT_SECRET: secret,
    GITHUB_PRIVATE_KEY_FILE: keyFile,
    ALLOWED_LOGINS: app.owner.login,
    MASTER_KEY: randomBytes(32).toString('base64'),
    DATABASE_PASSWORD: randomBytes(24).toString('hex'),
  };
  writeFileSync(envFile, Object.entries(settings).map(([name, value]) => `${name}=${JSON.stringify(value)}\n`).join(''), { mode: 0o600, flag: 'wx' });
  p.log.success(`配置已保存到 ${envFile}，只有你自己能读。`);
}

/** 启动数据库容器，只监听本机。数据保存在 Docker 卷里，重启后还在。 */
async function startDatabase(password) {
  const exists = docker('ps', '--all', '--filter', `name=^${DATABASE}$`, '--format', '{{.Names}}') !== '';
  if (exists) docker('start', DATABASE);
  else {
    execFileSync('docker', ['run', '--detach', '--name', DATABASE, '--env', 'POSTGRES_PASSWORD', '--publish', '127.0.0.1::5432', '--volume', `${DATABASE}:/var/lib/postgresql/data`, 'postgres:16'], { env: { ...process.env, POSTGRES_PASSWORD: password }, stdio: ['ignore', 'ignore', 'inherit'] });
  }
  for (let attempt = 0; ; attempt++) {
    try {
      // 通过网络端口检查：初始化期间的临时服务只监听容器内部。
      docker('exec', DATABASE, 'pg_isready', '--quiet', '--host', '127.0.0.1', '--username', 'postgres');
      break;
    } catch {
      if (attempt >= 60) stop(`数据库没有启动成功，请查看：docker logs ${DATABASE}`);
      await new Promise(done => setTimeout(done, 500));
    }
  }
  return `postgres://postgres:${password}@${docker('port', DATABASE, '5432/tcp').split('\n')[0]}/postgres`;
}

if (!existsSync(envFile)) await configure();
process.loadEnvFile(envFile);
try {
  docker('image', 'inspect', 'crewdev-sandbox:dev');
} catch (error) {
  stop(`Docker 不可用，或者还没有沙箱镜像。请先运行：docker build -t crewdev-sandbox:dev ${join(root, 'sandbox')}\n${String(error.stderr ?? error.message).trim()}`);
}
p.log.step('编译……');
execFileSync('corepack', ['pnpm', 'run', 'build'], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
p.log.step('启动数据库……');
const { DATABASE_PASSWORD, ...rest } = process.env;
const DATABASE_URL = await startDatabase(DATABASE_PASSWORD);
p.log.success(`请在浏览器中打开 http://127.0.0.1:${PORT}，按 Ctrl+C 停止。`);
const server = spawn(process.execPath, [join(root, 'out/dist/server/main.js')], {
  cwd: root,
  stdio: 'inherit',
  // 本机 Docker 可能不支持资源限制。这里只有你自己使用，所以允许；内测环境不能这样设置。
  env: { SANDBOX_ALLOW_UNENFORCED_LIMITS: 'true', SANDBOX_NAMESPACE: 'crewdev-dev', DATA_DIR: join(root, 'out', 'cloud-data'), ...rest, PORT, PUBLIC_URL: `http://127.0.0.1:${PORT}`, DATABASE_URL },
});
// Ctrl+C 会同时发给子进程，这里等它保存好进度再退出。
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => signal === 'SIGTERM' && server.kill(signal));
server.on('exit', code => process.exit(code ?? 1));
