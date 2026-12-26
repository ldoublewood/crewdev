import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { PRODUCT } from '../../product.js';
import { CrewError } from '../errors.js';

/** full：四个角色；lite：没有架构师，工程师一次完成，验证和报告规则不变。 */
export const TASK_MODES = ['full', 'lite'] as const;
export type TaskMode = (typeof TASK_MODES)[number];

export const ROLES = ['productManager', 'architect', 'engineer', 'tester'] as const;
export type Role = (typeof ROLES)[number];

/** 内置的模拟模型：按固定脚本回答，不联网、不花钱，只用来体验流程。 */
export const DEMO_MODEL = 'demo/scripted';

const roleSchema = z.strictObject({
  model: z.string().regex(/^[^/\s]+\/\S+$/, '格式应为 供应商/模型'),
});

const price = z.number().nonnegative();

export const configSchema = z.strictObject({
  language: z.enum(['zh', 'en']).default('zh'),
  commands: z
    .strictObject({
      /** 跳过确认的命令前缀，例如 "npm ci"。不能解除禁止。 */
      allow: z.array(z.string().trim().min(1)).default([]),
      timeoutSeconds: z.number().int().min(1).max(3600).default(300),
      /** auto：系统支持就开启隔离；off：关闭。 */
      isolation: z.enum(['auto', 'off']).default('auto'),
      /** 隔离环境里额外可读的绝对路径，例如装在主目录里的工具链。 */
      readOnlyPaths: z.array(z.string().startsWith('/')).default([]),
      /** 允许传给命令的环境变量名。像密钥的名字会被拒绝。 */
      env: z.array(z.string().regex(/^(?!.*(KEY|TOKEN|SECRET|PASSW|CREDENTIAL))\w+$/i, '不能把疑似密钥的变量传给命令')).default([]),
    })
    .prefault({}),
  budget: z
    .strictObject({
      /** 每个任务的上限，null 表示不限。币种与 pricing.currency 相同。 */
      maxCost: z.number().positive().nullable().default(null),
      maxTokens: z.number().int().positive().nullable().default(2_000_000),
    })
    .prefault({}),
  pricing: z
    .strictObject({
      currency: z.string().default('USD'),
      /** 每百万 token 的价格，键为“供应商/模型”。 */
      models: z.record(z.string(), z.strictObject({ input: price, cachedInput: price.optional(), output: price })).default({}),
    })
    .prefault({}),
  roles: z.strictObject({
    productManager: roleSchema,
    architect: roleSchema,
    engineer: roleSchema,
    tester: roleSchema,
  }),
});
export type CrewConfig = z.infer<typeof configSchema>;

/** 新配置只写最常改的部分，其余使用默认值。 */
function defaultConfig(): z.input<typeof configSchema> {
  const role = () => ({ model: DEMO_MODEL });
  return {
    language: 'zh',
    roles: { productManager: role(), architect: role(), engineer: role(), tester: role() },
    budget: { maxCost: null, maxTokens: 2_000_000 },
  };
}

export function configPath(repoRoot: string): string {
  return join(repoRoot, PRODUCT.configDirName, 'config.json');
}

export function writeDefaultConfig(repoRoot: string): string {
  const path = configPath(repoRoot);
  if (existsSync(path)) throw new CrewError('CONFIG_EXISTS', path);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(defaultConfig(), null, 2) + '\n', { flag: 'wx' });
  return path;
}

export function readConfig(repoRoot: string): CrewConfig {
  const path = configPath(repoRoot);
  if (!existsSync(path)) throw new CrewError('CONFIG_MISSING', path);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new CrewError('CONFIG_INVALID', `${path}\n${(error as Error).message}`);
  }
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) throw new CrewError('CONFIG_INVALID', `${path}\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
