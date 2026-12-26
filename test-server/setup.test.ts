import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { afterEach, expect, it } from 'vitest';
import { createGitHubApp, type CreatedApp } from '../src/server/github-app.js';
import { assertDeploymentIsSafe, assertDockerIsReachable, prepareEnvironment } from '../src/server/prepare.js';

const servers: Server[] = [];
afterEach(() => servers.splice(0).forEach(server => server.close()));

/** 模拟 GitHub 用临时代码换取 App 信息的接口。 */
async function fakeApi(status = 201) {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(`${request.method} ${request.url}`);
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 7, slug: 'crewdev-x', name: 'crewdev-x', client_id: 'Iv1', client_secret: 'secret-value', pem: 'PEM-VALUE', owner: { login: 'alice' } }));
  });
  servers.push(server);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  await new Promise(done => server.close(done));
  return port;
}

async function begin(apiUrl: string) {
  const port = await freePort();
  const publicUrl = `http://127.0.0.1:${port}`;
  let app!: Promise<CreatedApp>;
  await new Promise<void>(ready => {
    app = createGitHubApp({ port, host: '127.0.0.1', publicUrl, accessCode: 'code-123', onReady: ready, apiUrl });
    app.catch(() => undefined);
  });
  // 没有日志里的代码就打不开，防止别人抢先设置
  expect((await fetch(publicUrl)).status).toBe(403);
  expect((await fetch(`${publicUrl}/?setup=wrong`)).status).toBe(403);
  const html = await (await fetch(`${publicUrl}/?setup=code-123`)).text();
  const manifest = JSON.parse(html.match(/name="manifest" value="([^"]*)"/)![1]!.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code))));
  return { app, publicUrl, html, manifest, state: html.match(/state=([\w-]+)/)![1]! };
}

it('一键创建 GitHub App：设置与后台需要的一致，换回密钥后让出端口', async () => {
  const api = await fakeApi();
  const { app, publicUrl, html, manifest, state } = await begin(api.url);
  expect(html).toContain('https://github.com/settings/apps/new?state=');
  expect(manifest).toMatchObject({
    callback_urls: [`${publicUrl}/auth/callback`],
    setup_url: `${publicUrl}/auth/login`,
    setup_on_update: true,
    request_oauth_on_install: false,
    public: false,
    hook_attributes: { active: false },
    default_permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
  });
  // 名称不能超过 GitHub 的长度限制
  expect(manifest.name.length).toBeLessThanOrEqual(34);

  // 伪造的跳转不会被接受，也不会联系 GitHub
  expect((await fetch(`${publicUrl}/created?code=x&state=wrong`)).status).toBe(400);
  expect(api.seen).toEqual([]);

  const done = await (await fetch(`${publicUrl}/created?code=abc%2F..&state=${state}`)).text();
  expect(api.seen).toEqual(['POST /app-manifests/abc%2F../conversions']);
  expect(done).toContain('https://github.com/apps/crewdev-x/installations/new');
  expect(done).not.toMatch(/secret-value|PEM-VALUE/);
  expect(await app).toMatchObject({ id: 7, client_secret: 'secret-value', pem: 'PEM-VALUE' });
  await expect(fetch(publicUrl)).rejects.toThrow();
});

it('GitHub 没有接受时：说明原因并结束', async () => {
  const api = await fakeApi(404);
  const { app, publicUrl, state } = await begin(api.url);
  expect((await fetch(`${publicUrl}/created?code=x&state=${state}`)).status).toBe(502);
  await expect(app).rejects.toThrow('GitHub 返回 404');
});

/** .env.example 的参数经过 compose 之后，后台实际收到的环境变量。 */
function development(): Record<string, string | undefined> {
  const e = parseEnv(readFileSync(join(import.meta.dirname, '../.env.example'), 'utf8'));
  return { ...e, DOCKER_HOST: e['SANDBOX_DOCKER_HOST'], DATABASE_URL: `postgres://crewdev:${e['DB_PASSWORD']}@db:5432/crewdev` };
}
/** 按注释里的建议值改成的生产配置。 */
const production = { PUBLIC_URL: 'https://crew.example.com', DATABASE_URL: 'postgres://crewdev:abc@db/crewdev', PLATFORM_DEEPSEEK_API_KEY: 'x', DOCKER_HOST: 'tcp://10.0.0.2:2376', SANDBOX_RUNTIME: 'runsc', SANDBOX_ALLOW_UNENFORCED_LIMITS: 'false' };

it('开发配置只能给本机使用；对外提供服务时，每一项不安全的设置都会被指出', () => {
  expect(() => assertDeploymentIsSafe(development())).not.toThrow();
  expect(() => assertDeploymentIsSafe({ ...development(), ...production })).not.toThrow();
  // 只改地址，其余仍是开发配置
  let message = '';
  try {
    assertDeploymentIsSafe({ ...development(), PUBLIC_URL: 'http://192.168.1.5:8787' });
  } catch (error) {
    message = (error as Error).message;
  }
  for (const name of ['PUBLIC_URL', 'DB_PASSWORD', 'PLATFORM_DEEPSEEK_API_KEY', 'SANDBOX_DOCKER_HOST', 'SANDBOX_RUNTIME', 'SANDBOX_ALLOW_UNENFORCED_LIMITS']) expect(message).toContain(`- ${name}`);
  // 从生产配置逐项改回开发配置，都要拒绝
  for (const name of Object.keys(production).filter(n => n !== 'PUBLIC_URL')) expect(() => assertDeploymentIsSafe({ ...development(), ...production, [name]: development()[name] || undefined }), name).toThrow();
  // 用 E2B 时不需要沙箱服务器
  expect(() => assertDeploymentIsSafe({ ...development(), ...production, SANDBOX_PROVIDER: 'e2b', DOCKER_HOST: undefined, SANDBOX_RUNTIME: undefined })).not.toThrow();
});

it('测试环境可以允许不使用 HTTPS：启动时提醒，其余检查不受影响', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'crew-http-'));
  try {
    const staging = { ...development(), ...production, DATA_DIR: dir, PUBLIC_URL: 'http://192.168.1.5:8787', GITHUB_APP_ID: '8' };
    const start = async (env: NodeJS.ProcessEnv) => {
      const logs: string[] = [];
      await prepareEnvironment({ ...env }, message => logs.push(message));
      return logs.join('\n');
    };
    // 默认拒绝，并说明可以用哪个参数放开
    for (const value of ['', 'false']) await expect(start({ ...staging, ALLOW_INSECURE_HTTP: value })).rejects.toThrow('ALLOW_INSECURE_HTTP');
    expect(await start({ ...staging, ALLOW_INSECURE_HTTP: 'true' })).toContain('没有加密');
    // 已经使用 HTTPS 或只给本机使用时，不需要提醒
    for (const url of [production.PUBLIC_URL, 'http://127.0.0.1:8787']) expect(await start({ ...staging, ALLOW_INSECURE_HTTP: 'true', PUBLIC_URL: url })).toBe('');
    // 只放开 HTTPS 这一项
    await expect(start({ ...staging, ALLOW_INSECURE_HTTP: 'true', SANDBOX_RUNTIME: '' })).rejects.toThrow('SANDBOX_RUNTIME');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('Docker 接口的位置不对时，启动就说明怎么改', () => {
  expect(() => assertDockerIsReachable({ SANDBOX_PROVIDER: 'docker', DOCKER_HOST: `unix://${tmpdir()}` })).toThrow('SANDBOX_DOCKER_SOCKET');
  for (const env of [{ SANDBOX_PROVIDER: 'e2b', DOCKER_HOST: 'unix:///none' }, { SANDBOX_PROVIDER: 'docker', DOCKER_HOST: 'tcp://10.0.0.2:2376' }]) expect(() => assertDockerIsReachable(env)).not.toThrow();
});

it('已保存的 App 直接使用；填写了的参数优先', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'crew-prepare-'));
  try {
    writeFileSync(join(dir, 'github-app.json'), JSON.stringify({ slug: 's', id: '7', clientId: 'c', clientSecret: 'secret', owner: 'alice' }));
    const env = () => ({ ...development(), DATA_DIR: dir });
    const first = await prepareEnvironment(env(), () => {});
    expect(first).toMatchObject({ GITHUB_APP_ID: '7', ALLOWED_LOGINS: 'alice', GITHUB_PRIVATE_KEY_FILE: join(dir, 'github-app.pem') });
    // 手工填写 App 时，私钥从参数里取出，不留在环境变量中
    const manual = await prepareEnvironment({ ...env(), GITHUB_APP_ID: '8', GITHUB_PRIVATE_KEY_BASE64: Buffer.from('PEM').toString('base64') }, () => {});
    expect(manual).not.toHaveProperty('GITHUB_PRIVATE_KEY_BASE64');
    expect(readFileSync(manual['GITHUB_PRIVATE_KEY_FILE']!, 'utf8')).toBe('PEM');
    // 填写了的参数优先
    expect(await prepareEnvironment({ ...env(), ALLOWED_LOGINS: 'bob' }, () => {})).toMatchObject({ ALLOWED_LOGINS: 'bob' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('compose 用到的参数都在 .env.example 里有说明，生产建议值没有遗漏', () => {
  const root = join(import.meta.dirname, '..');
  const example = readFileSync(join(root, '.env.example'), 'utf8');
  const used = new Set([...readFileSync(join(root, 'docker-compose.yml'), 'utf8').matchAll(/\$\{([A-Z0-9_]+)/g)].map(m => m[1]!));
  const defined = Object.keys(parseEnv(example));
  expect([...used].filter(name => !defined.includes(name))).toEqual([]);
  expect(defined.filter(name => !used.has(name))).toEqual(['COMPOSE_PROFILES']);
  // 每一段参数前面都有生产建议
  for (const block of example.split(/\n\n/).filter(b => /^[A-Z0-9_]+=/m.test(b))) expect(block, block).toContain('【生产】');
  // 只有一份 compose 文件和一份环境变量示例
  for (const name of ['docker-compose.override.yml', 'docker-compose.prod.yml', 'docker-compose.dev.yml', '.env.production']) expect(existsSync(join(root, name))).toBe(false);
});
