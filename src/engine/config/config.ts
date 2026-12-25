import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { PRODUCT } from '../../product.js';
import { CrewError } from '../errors.js';

export const ROLES = ['productManager', 'architect', 'engineer', 'tester'] as const;
export type Role = (typeof ROLES)[number];

/** 内置的模拟模型：按固定脚本回答，不联网、不花钱，只用来体验流程。 */
export const DEMO_MODEL = 'demo/scripted';

const roleSchema = z.strictObject({
  model: z.string().regex(/^[^/\s]+\/\S+$/, '格式应为 供应商/模型'),
});

export const configSchema = z.strictObject({
  language: z.enum(['zh', 'en']).default('zh'),
  roles: z.strictObject({
    productManager: roleSchema,
    architect: roleSchema,
    engineer: roleSchema,
    tester: roleSchema,
  }),
});
export type CrewConfig = z.infer<typeof configSchema>;

export function defaultConfig(): CrewConfig {
  const role = () => ({ model: DEMO_MODEL });
  return { language: 'zh', roles: { productManager: role(), architect: role(), engineer: role(), tester: role() } };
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
