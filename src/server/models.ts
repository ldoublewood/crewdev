import type { MastraModelConfig } from '@mastra/core/llm';
import type { CrewConfig, Role } from '../engine/config/config.js';
import { CrewError } from '../engine/errors.js';

/** 平台自己的模型密钥：厂商 → 密钥。 */
export type ModelKeys = ReadonlyMap<string, string>;

/**
 * 每百万 token 的价格（美元），用来计算费用、执行用户额度。只写核实过的，不猜测。
 * 费用由平台支付，所以不在这里的模型一律不能使用。
 * DeepSeek：官网高峰时段价格，2026-12-25 查询；非高峰减半，所以估算偏高。
 */
export const MODEL_PRICES: CrewConfig['pricing']['models'] = {
  'deepseek/deepseek-v4-flash': { input: 0.3, cachedInput: 0.006, output: 1.2 },
};

function keyFor(model: string, keys: ModelKeys): string | undefined {
  return Object.hasOwn(MODEL_PRICES, model) ? keys.get(model.slice(0, model.indexOf('/'))) : undefined;
}

/** 用户可以选用的模型：知道价格，并且平台有对应的密钥。 */
export function availableModels(keys: ModelKeys): string[] {
  return Object.keys(MODEL_PRICES).filter(model => keyFor(model, keys));
}

/** 使用平台配置的密钥。没有时必须报错：否则模型库会去读其他环境变量里的密钥。 */
export function platformModels(keys: ModelKeys): (role: Role, model: string) => MastraModelConfig {
  return (role, model) => {
    const apiKey = keyFor(model, keys);
    if (!apiKey) throw new CrewError('API_KEY_MISSING', `目前不能使用 ${model}（${role}），请联系管理员`);
    return { id: model as `${string}/${string}`, apiKey };
  };
}
