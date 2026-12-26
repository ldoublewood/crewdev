// 在本机一条命令启动云端版。
//   node scripts/cloud-dev.mjs          连接真实的 GitHub，第一次运行时引导你创建 App
//   node scripts/cloud-dev.mjs --demo   演示模式：不需要 GitHub 账号和模型密钥，退出后不留数据
//   node scripts/cloud-dev.mjs --manual 使用已经手工创建的 GitHub App
// 密钥只保存在 .env.cloud 和 .env.cloud.pem（只有你自己能读，已被 Git 忽略）。
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createSign, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createGitHubApp } from './lib/github-app.mjs';

const { values: options } = parseArgs({ options: { demo: { type: 'boolean' }, manual: { type: 'boolean' }, 'app-id': { type: 'string' }, 'client-id': { type: 'string' } } });
const root = join(import.meta.dirname, '..');
const envFile = process.env.CREW_ENV_FILE ?? join(root, '.env.cloud');
const buildDir = process.env.CREW_BUILD_DIR ?? join(root, 'out');
const database = process.env.CREW_DEV_DATABASE ?? (options.demo ? 'crewdev-demo-pg' : 'crewdev-dev-pg');
const port = process.env.PORT ?? (options.demo ? '8788' : '8787');
// 浏览器按主机名区分登录状态。演示用 localhost，就不会和真实环境互相影响。
const publicUrl = `http://${options.demo ? 'localhost' : '127.0.0.1'}:${port}`;
const IMAGE = 'crewdev-sandbox:dev';

const say = message => console.log(`\n${message}`);
function stop(message) {
  console.error(`\n${message}`);
  process.exit(1);
}
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
/** 运行一个步骤，把过程显示给用户，失败就停下。 */
function step(command, args, failure) {
  if (spawnSync(command, args, { cwd: root, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' } }).status !== 0) stop(failure);
}

function checkTools() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) stop(`需要 Node.js 22.13 以上，现在是 ${process.versions.node}。下载：https://nodejs.org`);
  if (spawnSync('git', ['--version']).status !== 0) stop('没有找到 Git，请先安装：https://git-scm.com');
  const found = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8' });
  if (found.error) stop('没有找到 Docker，请先安装并启动：https://docs.docker.com/get-started/get-docker/');
  if (found.status !== 0) stop(`Docker 没有运行，或者当前用户没有权限使用它：\n${found.stderr.trim()}`);
}

function prepare() {
  if (!existsSync(join(root, 'node_modules', 'hono'))) {
    say('安装依赖（只需要一次）……');
    step('corepack', ['pnpm', 'install', '--frozen-lockfile'], '安装依赖失败，请检查网络后重新运行。');
  }
  if (spawnSync('docker', ['image', 'inspect', IMAGE]).status !== 0) {
    say('准备沙箱镜像（只需要一次，可能要几分钟）……');
    step('docker', ['build', '--tag', IMAGE, join(root, 'sandbox')], '沙箱镜像没有准备好，请检查网络后重新运行。');
  }
  say('编译……');
  step(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json', '--outDir', join(buildDir, 'dist')], '编译失败。');
  step(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build', 'web', '--outDir', join(buildDir, 'web'), '--logLevel', 'error'], '网页编译失败。');
}

/** 启动数据库容器，只监听本机。演示的数据放在内存里，停止后消失；否则保存在 Docker 卷里。 */
async function startDatabase(password) {
  if (options.demo) spawnSync('docker', ['rm', '--force', '--volumes', database]);
  const exists = docker('ps', '--all', '--filter', `name=^${database}$`, '--format', '{{.Names}}') !== '';
  if (exists) docker('start', database);
  else {
    const storage = options.demo ? ['--rm', '--tmpfs', '/var/lib/postgresql/data'] : ['--volume', `${database}:/var/lib/postgresql/data`];
    execFileSync('docker', ['run', '--detach', '--name', database, '--env', 'POSTGRES_PASSWORD', '--publish', '127.0.0.1::5432', ...storage, 'postgres:16'], { env: { ...process.env, POSTGRES_PASSWORD: password }, stdio: ['ignore', 'ignore', 'inherit'] });
  }
  for (let attempt = 0; ; attempt++) {
    // 通过网络端口检查：初始化期间的临时服务只监听容器内部。
    if (spawnSync('docker', ['exec', database, 'pg_isready', '--quiet', '--host', '127.0.0.1', '--username', 'postgres']).status === 0) break;
    if (attempt >= 60) stop(`数据库没有启动成功，请查看：docker logs ${database}`);
    await new Promise(done => setTimeout(done, 500));
  }
  return `postgres://postgres:${password}@${docker('port', database, '5432/tcp').split('\n')[0]}/postgres`;
}

function save(app) {
  const settings = {
    GITHUB_APP_SLUG: app.slug,
    GITHUB_APP_ID: String(app.id),
    GITHUB_CLIENT_ID: app.clientId,
    GITHUB_CLIENT_SECRET: app.clientSecret,
    GITHUB_PRIVATE_KEY_FILE: app.keyFile,
    ALLOWED_LOGINS: app.owner,
    MASTER_KEY: randomBytes(32).toString('base64'),
    DATABASE_PASSWORD: randomBytes(24).toString('hex'),
  };
  writeFileSync(envFile, Object.entries(settings).map(([name, value]) => `${name}=${JSON.stringify(value)}\n`).join(''), { mode: 0o600, flag: 'wx' });
  say(`GitHub App“${app.name}”已配置好，允许登录的用户：${app.owner}。\n配置保存在 ${envFile}，只有你自己能读。`);
}

async function configure() {
  // 数据库的密码只在第一次创建时设置，配置丢了就对不上。
  if (docker('volume', 'ls', '--quiet', '--filter', `name=^${database}$`) !== '') stop(`找不到配置文件 ${envFile}，但之前的数据库还在。\n请把配置文件放回原处。如果不需要以前的数据，先运行：docker rm -f ${database}; docker volume rm ${database}`);
  if (options.manual || options['app-id']) return configureManually();
  const app = await createGitHubApp({
    port,
    publicUrl,
    onReady: () => say(`第一次使用，需要创建一个属于你自己的 GitHub App（免费，约一分钟）。\n请在这台电脑的浏览器中打开：${publicUrl}`),
  }).catch(error => stop(error.code === 'EADDRINUSE' ? `端口 ${port} 已被占用，请先停止占用它的程序，或用 PORT=其他端口 重新运行。` : `没有创建成功：${error.message}。请重新运行。`));
  const keyFile = `${envFile}.pem`;
  writeFileSync(keyFile, app.pem, { mode: 0o600 });
  save({ slug: app.slug, id: app.id, name: app.name, owner: app.owner.login, clientId: app.client_id, clientSecret: app.client_secret, keyFile });
}

/** 使用已有的 App：询问编号、私钥位置和 Client secret。 */
async function configureManually() {
  const p = await import('@clack/prompts');
  if (!process.stdin.isTTY) stop('需要填写信息，请在交互式终端里运行。');
  const answer = value => (p.isCancel(value) ? process.exit(130) : value.trim());
  const validate = text => (text?.trim() ? undefined : '不能为空');
  const appId = options['app-id'] ?? answer(await p.text({ message: 'App ID', validate }));
  const clientId = options['client-id'] ?? answer(await p.text({ message: 'Client ID', validate }));
  const expand = text => resolve(text.trim().replace(/^['"]|['"]$/g, '').replace(/^~(?=\/)/, homedir()));
  const keyFile = expand(answer(await p.text({
    message: '私钥 .pem 文件的完整路径',
    validate: text => (text?.trim() && existsSync(expand(text)) && readFileSync(expand(text), 'utf8').includes('PRIVATE KEY') ? undefined : '找不到这个文件，或者它不是私钥'),
  })));
  const clientSecret = answer(await p.password({ message: 'Client secret（输入时不显示）', validate }));
  const app = await readApp(appId, readFileSync(keyFile, 'utf8'));
  const wanted = { contents: 'write', pull_requests: 'write', metadata: 'read' };
  for (const [name, level] of Object.entries(wanted)) if (app.permissions[name] !== level) p.log.warn(`权限 ${name} 应为 ${level}，现在是 ${app.permissions[name] ?? '无'}。请在 App 的 Permissions 页面修改，并在安装页面接受新权限。`);
  for (const name of Object.keys(app.permissions)) if (!(name in wanted)) p.log.warn(`多出了不需要的权限 ${name}，建议在 App 的 Permissions 页面去掉。`);
  save({ slug: app.slug, id: appId, name: app.name, owner: app.owner.login, clientId, clientSecret, keyFile });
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

checkTools();
prepare();
if (!options.demo) {
  if (!existsSync(envFile)) await configure();
  process.loadEnvFile(envFile);
}
say('启动数据库……');
const { DATABASE_PASSWORD = randomBytes(24).toString('hex'), ...rest } = process.env;
const DATABASE_URL = await startDatabase(DATABASE_PASSWORD);
const env = options.demo
  ? { ...rest, PORT: port, DATABASE_URL, DEMO_DIR: process.env.DEMO_DIR ?? join(root, 'out', 'demo'), DEMO_SOURCE: join(root, 'examples', '1-slugify', 'repo') }
  : // 本机 Docker 可能不支持资源限制。这里只有你自己使用，所以允许；给别人使用的环境不能这样设置。
    { SANDBOX_ALLOW_UNENFORCED_LIMITS: 'true', SANDBOX_NAMESPACE: 'crewdev-dev', DATA_DIR: join(root, 'out', 'cloud-data'), ...rest, PORT: port, PUBLIC_URL: publicUrl, DATABASE_URL };
const server = spawn(process.execPath, [join(buildDir, 'dist', options.demo ? 'demo/main.js' : 'server/main.js')], { cwd: root, stdio: 'inherit', env });
say(`${options.demo ? '演示模式：' : ''}请在这台电脑的浏览器中打开 ${publicUrl}，按 Ctrl+C 停止。\n`);
// Ctrl+C 会同时发给子进程，这里等它保存好进度再退出。
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => signal === 'SIGTERM' && server.kill(signal));
server.on('exit', code => {
  if (options.demo) spawnSync('docker', ['rm', '--force', '--volumes', database]);
  process.exit(code ?? 1);
});
