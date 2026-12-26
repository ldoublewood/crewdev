import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { DockerProvider } from '../sandbox/docker.js';
import { E2BProvider } from '../sandbox/e2b.js';
import type { SandboxProvider } from '../sandbox/types.js';
import { assertRegistrationIsSafe, type Registration } from './accounts.js';
import type { ModelKeys } from './models.js';
import { defaultQuotaSchema } from './quota.js';

const flag = z.enum(['true', 'false']).default('false').transform(v => v === 'true');

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  /** 平台支付模型费用的密钥。没有时可以启动，但不能新建任务。 */
  PLATFORM_DEEPSEEK_API_KEY: z.string().trim().regex(/^[\w.:=+/-]{20,500}$/, '格式不正确').optional(),
  USER_QUOTA_USD: defaultQuotaSchema,
  PUBLIC_URL: z.url(),
  PORT: z.coerce.number().int().default(8787),
  /** 监听地址。对外提供服务时应该放在反向代理后面。 */
  HOST: z.string().default('127.0.0.1'),
  DATA_DIR: z.string().startsWith('/'),
  /** 等待用户超过多少天后收起沙箱。 */
  PARK_AFTER_DAYS: z.coerce.number().positive().default(7),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).default(2),
  REGISTRATION: z.enum(['closed', 'invite', 'open']).default('invite'),
  /** 不需要邀请码就能登录的 GitHub 用户名，用逗号分隔。 */
  ALLOWED_LOGINS: z.string().default('').transform(v => v.split(',').map(s => s.trim()).filter(Boolean)),
  /** App 网址 github.com/apps/ 后面的部分。 */
  GITHUB_APP_SLUG: z.string().regex(/^[a-z0-9-]+$/),
  GITHUB_APP_ID: z.string().min(1),
  GITHUB_CLIENT_ID: z.string().min(1),
  GITHUB_CLIENT_SECRET: z.string().min(1),
  GITHUB_PRIVATE_KEY_FILE: z.string().startsWith('/'),
  SANDBOX_PROVIDER: z.enum(['docker', 'e2b']).default('docker'),
  /** 区分不同环境的沙箱。同一个账号或 Docker 上的两套后台必须不同，否则会互相清理。 */
  SANDBOX_NAMESPACE: z.string().regex(/^[a-z0-9-]+$/),
  SANDBOX_IMAGE: z.string().default('crewdev-sandbox:dev'),
  SANDBOX_RUNTIME: z.string().optional(),
  SANDBOX_MEMORY_MB: z.coerce.number().int().default(2048),
  SANDBOX_CPUS: z.coerce.number().default(2),
  SANDBOX_PIDS: z.coerce.number().int().default(512),
  /** 只有开发者自己使用时才能打开。 */
  SANDBOX_ALLOW_UNENFORCED_LIMITS: flag,
  E2B_API_KEY: z.string().optional(),
  E2B_TEMPLATE: z.string().default('crewdev-sandbox-dev'),
});

const SECRET_NAMES = ['DATABASE_URL', 'PLATFORM_DEEPSEEK_API_KEY', 'GITHUB_CLIENT_SECRET', 'E2B_API_KEY'] as const;

export interface ServerConfig {
  databaseUrl: string;
  modelKeys: ModelKeys;
  /** 每个用户默认的额度（美元）。 */
  defaultQuota: number;
  publicUrl: string;
  port: number;
  host: string;
  dataDir: string;
  concurrency: number;
  parkAfterMs: number;
  registration: Registration;
  installUrl: string;
  github: { appId: string; clientId: string; clientSecret: string; privateKey: string; webUrl?: string; apiUrl?: string };
  provider: SandboxProvider;
  /** 写日志前要去掉的内容。 */
  secrets: string[];
}

/** 读取配置，并从环境变量中移除密钥，这样后台启动的 git 等子进程不会继承到它们。 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) throw new Error(`配置有误：\n${z.prettifyError(parsed.error)}`);
  const c = parsed.data;
  const secrets = SECRET_NAMES.flatMap(name => env[name] ?? []);
  for (const name of SECRET_NAMES) delete env[name];

  const provider = createProvider(c);
  const registration: Registration = c.REGISTRATION === 'open' ? { mode: 'open' } : { mode: c.REGISTRATION, allowedLogins: c.ALLOWED_LOGINS };
  assertRegistrationIsSafe(registration, provider);
  return {
    databaseUrl: c.DATABASE_URL,
    modelKeys: new Map(c.PLATFORM_DEEPSEEK_API_KEY ? [['deepseek', c.PLATFORM_DEEPSEEK_API_KEY]] : []),
    defaultQuota: c.USER_QUOTA_USD,
    publicUrl: c.PUBLIC_URL,
    port: c.PORT,
    host: c.HOST,
    dataDir: c.DATA_DIR,
    concurrency: c.WORKER_CONCURRENCY,
    parkAfterMs: c.PARK_AFTER_DAYS * 86_400_000,
    registration,
    installUrl: `https://github.com/apps/${c.GITHUB_APP_SLUG}/installations/new`,
    github: { appId: c.GITHUB_APP_ID, clientId: c.GITHUB_CLIENT_ID, clientSecret: c.GITHUB_CLIENT_SECRET, privateKey: readFileSync(c.GITHUB_PRIVATE_KEY_FILE, 'utf8') },
    provider,
    secrets,
  };
}

function createProvider(c: z.infer<typeof schema>): SandboxProvider {
  if (c.SANDBOX_PROVIDER === 'e2b') {
    if (!c.E2B_API_KEY) throw new Error('使用 E2B 沙箱需要设置 E2B_API_KEY');
    return new E2BProvider({ apiKey: c.E2B_API_KEY, template: c.E2B_TEMPLATE, namespace: c.SANDBOX_NAMESPACE });
  }
  return new DockerProvider({
    image: c.SANDBOX_IMAGE,
    namespace: c.SANDBOX_NAMESPACE,
    runtime: c.SANDBOX_RUNTIME,
    memoryMb: c.SANDBOX_MEMORY_MB,
    cpus: c.SANDBOX_CPUS,
    pids: c.SANDBOX_PIDS,
    allowUnenforcedLimits: c.SANDBOX_ALLOW_UNENFORCED_LIMITS,
  });
}
