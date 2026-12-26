import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from '@mastra/core/agent';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/server/config.js';
import { availableModels, platformModels } from '../src/server/models.js';
import { createSecretFilter } from '../src/server/redact.js';
import { startLocalGitHub, type LocalGitHub } from '../src/demo/local-github.js';
import { createDatabase } from './helpers.js';

const PLATFORM_KEY = 'sk-platform-0123456789abcdef';
const root = join(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'crew-service-'));
let database: Awaited<ReturnType<typeof createDatabase>>;
let fake: LocalGitHub;

beforeAll(async () => {
  [database, fake] = await Promise.all([createDatabase(), startLocalGitHub()]);
  writeFileSync(join(dir, 'app.pem'), fake.options.privateKey);
});
afterAll(async () => {
  await fake?.close();
  await database?.drop();
  rmSync(dir, { recursive: true, force: true });
});

const settings = (extra: Record<string, string> = {}): Record<string, string> => ({
  DATABASE_URL: database.url,
  PLATFORM_DEEPSEEK_API_KEY: PLATFORM_KEY,
  PUBLIC_URL: 'http://127.0.0.1:1',
  DATA_DIR: join(dir, 'data'),
  ALLOWED_LOGINS: 'alice, bob',
  GITHUB_APP_SLUG: 'crewdev-test',
  GITHUB_APP_ID: '12345',
  GITHUB_CLIENT_ID: 'client-id',
  GITHUB_CLIENT_SECRET: 'client-secret-value',
  GITHUB_PRIVATE_KEY_FILE: join(dir, 'app.pem'),
  SANDBOX_NAMESPACE: `crewdev-test-${process.pid}`,
  ...extra,
});

describe('配置', () => {
  it('读取后从环境变量中移除密钥，子进程继承不到', () => {
    const env = settings({ E2B_API_KEY: 'e2b_0123456789' });
    const config = loadConfig(env);
    expect(config.registration).toEqual({ mode: 'invite', allowedLogins: ['alice', 'bob'] });
    for (const name of ['DATABASE_URL', 'PLATFORM_DEEPSEEK_API_KEY', 'GITHUB_CLIENT_SECRET', 'E2B_API_KEY']) expect(env).not.toHaveProperty(name);
  });

  it('只改配置就能切换沙箱；Docker 沙箱加公开注册时拒绝启动', () => {
    expect(loadConfig(settings()).provider.name).toBe('docker');
    expect(loadConfig(settings({ SANDBOX_PROVIDER: 'e2b', E2B_API_KEY: 'x' })).provider.name).toBe('e2b');
    expect(() => loadConfig(settings({ REGISTRATION: 'open' }))).toThrow('不能开放公开注册');
    expect(loadConfig(settings({ REGISTRATION: 'open', SANDBOX_PROVIDER: 'e2b', E2B_API_KEY: 'x' })).registration).toEqual({ mode: 'open' });
  });

  it('配置有误时说明是哪一项，不显示填写的内容', () => {
    let message = '';
    try {
      loadConfig(settings({ PLATFORM_DEEPSEEK_API_KEY: 'too short' }));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('PLATFORM_DEEPSEEK_API_KEY');
    expect(message).not.toContain('too short');
  });
});

it('平台的密钥只发给对应的模型厂商，即使环境变量里有别的密钥', async () => {
  vi.stubEnv('DEEPSEEK_API_KEY', 'sk-other-0123456789');
  const sent: { url: string; auth: string | null }[] = [];
  const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    sent.push({ url: request.url, auth: request.headers.get('authorization') });
    return new Response('{"error":{"message":"x"}}', { status: 401, headers: { 'content-type': 'application/json' } });
  });
  const model = platformModels(new Map([['deepseek', PLATFORM_KEY]]))('engineer', 'deepseek/deepseek-v4-flash');
  const agent = new Agent({ id: 'x', name: 'x', instructions: 'x', model });
  await agent.generate('hi').catch(() => undefined);
  network.mockRestore();
  vi.unstubAllEnvs();
  expect(sent.length).toBeGreaterThan(0);
  for (const { url, auth } of sent) {
    expect(new URL(url).hostname).toBe('api.deepseek.com');
    expect(auth).toBe(`Bearer ${PLATFORM_KEY}`);
  }
});

it('只能使用知道价格、并且平台有密钥的模型', () => {
  const keys = new Map([['deepseek', PLATFORM_KEY], ['openai', PLATFORM_KEY]]);
  expect(availableModels(keys)).toEqual(['deepseek/deepseek-v4-flash']);
  expect(availableModels(new Map())).toEqual([]);
  for (const model of ['deepseek/other', 'openai/gpt', 'toString', '__proto__/x']) expect(() => platformModels(keys)('engineer', model), model).toThrow('API_KEY_MISSING');
});

it('额度：没有填写时是 10 美元，可以是 0，不接受负数和文字', () => {
  expect(loadConfig(settings()).defaultQuota).toBe(10);
  expect(loadConfig(settings({ USER_QUOTA_USD: '0' })).defaultQuota).toBe(0);
  for (const value of ['-1', 'abc', 'Infinity']) expect(() => loadConfig(settings({ USER_QUOTA_USD: value })), value).toThrow('USER_QUOTA_USD');
});

it('隐藏已知的和看起来像的密钥，不影响普通内容', () => {
  const filter = createSecretFilter(['known-secret-value']);
  const text = `known-secret-value ghs_${'a'.repeat(36)} AKIA${'A'.repeat(16)} -----BEGIN RSA PRIVATE KEY-----\\nabc\\n-----END RSA PRIVATE KEY-----`;
  expect(filter(text)).toBe('[已隐藏] [已隐藏] [已隐藏] [已隐藏]');
  expect(filter('task-123 sk-short risk-management 普通文字')).toBe('task-123 sk-short risk-management 普通文字');
});

it('真实启动整个服务：接口可用，日志没有密钥，收到停止信号后正常退出', async () => {
  const dist = join(root, 'out', `test-dist-service-${process.pid}`);
  execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json', '--outDir', dist, '--noCheck'], { cwd: root });
  const port = await freePort();
  const child = spawn(process.execPath, [join(dist, 'server/main.js')], { env: { PATH: process.env['PATH'], HOME: process.env['HOME'], DOCKER_HOST: process.env['DOCKER_HOST'], ...settings({ PORT: String(port) }) } });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => (output += String(chunk)));
  try {
    await vi.waitFor(() => expect(output).toContain('工作进程已启动'), { timeout: 30_000 });
    expect(await (await fetch(`http://127.0.0.1:${port}/health`)).json()).toEqual({ ok: true });
    expect((await fetch(`http://127.0.0.1:${port}/api/me`)).status).toBe(401);
    const exited = new Promise(done => child.once('exit', done));
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
    for (const secret of [PLATFORM_KEY, 'client-secret-value', new URL(database.url).pathname]) expect(output).not.toContain(secret);
  } finally {
    child.kill('SIGKILL');
    rmSync(dist, { recursive: true, force: true });
  }
});

function freePort(): Promise<number> {
  return new Promise(done => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });
}
