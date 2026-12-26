import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { createGitHubApp } from './github-app.js';

/** .env.example 里的数据库密码，只能用于开发。 */
const DEV_DATABASE_PASSWORD = 'crewdev-dev-only';
const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];

const basics = z.object({
  PUBLIC_URL: z.url(),
  PORT: z.coerce.number().int().default(8787),
  HOST: z.string().default('127.0.0.1'),
  DATA_DIR: z.string().startsWith('/'),
});

const savedApp = z.object({ slug: z.string(), id: z.string(), clientId: z.string(), clientSecret: z.string(), owner: z.string() });

/**
 * 不是只给本机使用时，检查部署是否达到最低的安全要求。不达标就拒绝启动，而不是只在文档里提醒。
 */
export function assertDeploymentIsSafe(env: NodeJS.ProcessEnv): void {
  const url = new URL(env['PUBLIC_URL'] ?? '');
  if (LOCAL_HOSTS.includes(url.hostname)) return;
  const problems = [
    url.protocol !== 'https:' && 'PUBLIC_URL 必须以 https:// 开头，否则登录信息会被别人截获',
    env['DATABASE_URL']?.includes(DEV_DATABASE_PASSWORD) && 'DB_PASSWORD 还是开发用的默认密码，请用 openssl rand -hex 24 生成新的',
    !env['MASTER_KEY'] && 'MASTER_KEY 必须填写，请用 openssl rand -base64 32 生成，并另外保存一份',
    ...(env['SANDBOX_PROVIDER'] === 'e2b'
      ? []
      : [
          (env['DOCKER_HOST'] || 'unix:').startsWith('unix:') && 'SANDBOX_DOCKER_HOST 指向本机。别人的代码必须在另一台服务器上运行，否则能威胁到这里的密钥和数据库',
          env['SANDBOX_RUNTIME'] !== 'runsc' && 'SANDBOX_RUNTIME 必须是 runsc（gVisor），普通容器的隔离不够',
          env['SANDBOX_ALLOW_UNENFORCED_LIMITS'] === 'true' && 'SANDBOX_ALLOW_UNENFORCED_LIMITS 必须是 false',
        ]),
  ].filter(problem => typeof problem === 'string');
  if (problems.length > 0) throw new Error(`PUBLIC_URL 不是本机地址，说明会有别人访问，但下面的设置不安全：\n${problems.map(p => `  - ${p}`).join('\n')}\n建议值见 .env.example 里标有【生产】的说明`);
}

/** 使用本机 Docker 时，确认它的接口确实交给了后台。位置填错时 Docker 会悄悄建一个空目录，不检查的话要到运行任务时才出错。 */
export function assertDockerIsReachable(env: NodeJS.ProcessEnv): void {
  const host = env['DOCKER_HOST'] ?? '';
  if (env['SANDBOX_PROVIDER'] === 'e2b' || !host.startsWith('unix://')) return;
  const path = host.slice('unix://'.length);
  if (statSync(path, { throwIfNoEntry: false })?.isSocket()) return;
  throw new Error(`找不到 Docker 接口。请修改 .env 里的 SANDBOX_DOCKER_SOCKET。\n查看正确的位置：echo $DOCKER_HOST; docker context inspect --format '{{.Endpoints.docker.Host}}'\n（第一行有内容时以它为准，去掉开头的 unix://）`);
}

/**
 * 补齐没有填写的配置：主密钥自动生成，GitHub App 引导用户在网页上创建。都保存在数据目录里，下次直接使用。
 * 返回补齐后的环境变量，交给 loadConfig 检查。
 */
export async function prepareEnvironment(source: NodeJS.ProcessEnv, log: (message: string) => void): Promise<NodeJS.ProcessEnv> {
  // compose 会把没有填写的参数传成空字符串，当作没有设置。
  for (const [name, value] of Object.entries(source)) if (value === '') delete source[name];
  assertDeploymentIsSafe(source);
  const parsed = basics.safeParse(source);
  if (!parsed.success) throw new Error(`配置有误：\n${z.prettifyError(parsed.error)}`);
  const { PUBLIC_URL, PORT, HOST, DATA_DIR } = parsed.data;
  mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const save = (path: string, content: string) => writeFileSync(path, content, { mode: 0o600 });

  if (!source['MASTER_KEY']) {
    const path = join(DATA_DIR, 'master.key');
    if (!existsSync(path)) save(path, randomBytes(32).toString('base64'));
    source['MASTER_KEY'] = readFileSync(path, 'utf8');
  }
  if (source['GITHUB_APP_ID']) {
    const key = source['GITHUB_PRIVATE_KEY_BASE64'];
    if (key) {
      const path = join(DATA_DIR, 'github-app-manual.pem');
      save(path, Buffer.from(key, 'base64').toString());
      delete source['GITHUB_PRIVATE_KEY_BASE64'];
      source['GITHUB_PRIVATE_KEY_FILE'] = path;
    }
    return source;
  }

  const [infoPath, keyPath] = [join(DATA_DIR, 'github-app.json'), join(DATA_DIR, 'github-app.pem')];
  if (!existsSync(infoPath)) {
    const publicUrl = new URL(PUBLIC_URL).origin;
    const accessCode = randomBytes(12).toString('base64url');
    const app = await createGitHubApp({
      port: PORT,
      host: HOST,
      publicUrl,
      accessCode,
      onReady: () => log(`第一次使用，需要创建一个属于你自己的 GitHub App（免费，约一分钟）。\n\n    请在浏览器中打开：${publicUrl}/?setup=${accessCode}\n`),
    });
    save(keyPath, app.pem);
    // 最后才写这个文件：有它就说明设置已经完整。
    save(infoPath, JSON.stringify({ slug: app.slug, id: String(app.id), clientId: app.client_id, clientSecret: app.client_secret, owner: app.owner.login } satisfies z.infer<typeof savedApp>));
    log(`GitHub App“${app.name}”已创建。`);
  }
  const app = savedApp.parse(JSON.parse(readFileSync(infoPath, 'utf8')));
  return Object.assign(source, {
    GITHUB_APP_SLUG: app.slug,
    GITHUB_APP_ID: app.id,
    GITHUB_CLIENT_ID: app.clientId,
    GITHUB_CLIENT_SECRET: app.clientSecret,
    GITHUB_PRIVATE_KEY_FILE: keyPath,
    // 没有指定名单时，只有 App 的所有者不需要邀请码。
    ALLOWED_LOGINS: source['ALLOWED_LOGINS'] ?? app.owner,
  });
}
