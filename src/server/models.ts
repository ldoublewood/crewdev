import type { MastraModelConfig } from '@mastra/core/llm';
import type { CrewConfig, Role } from '../engine/config/config.js';
import { CrewError } from '../engine/errors.js';

/** 可以填写密钥的模型厂商。请求地址由程序决定，用户不能指定，避免后台被用来访问内网。 */
export const MODEL_PROVIDERS = ['deepseek', 'openai', 'anthropic', 'google'] as const;

export function providerOf(model: string): string {
  return model.slice(0, model.indexOf('/'));
}

/** 使用用户自己的密钥。缺少密钥时必须报错：否则模型库会去读后台的环境变量，变成由平台付费。 */
export function userModels(keys: ReadonlyMap<string, string>): (role: Role, model: string) => MastraModelConfig {
  return (role, model) => {
    const provider = providerOf(model);
    const apiKey = (MODEL_PROVIDERS as readonly string[]).includes(provider) ? keys.get(provider) : undefined;
    if (!apiKey) throw new CrewError('API_KEY_MISSING', `没有可用的 ${provider} 密钥（${role} 使用 ${model}）`);
    return { id: model as `${string}/${string}`, apiKey };
  };
}

/**
 * 每百万 token 的价格（美元），用来估算费用和执行费用上限。只写核实过的，不猜测。
 * DeepSeek：官网高峰时段价格，2026-12-25 查询；非高峰减半，所以估算偏高。
 */
export const MODEL_PRICES: CrewConfig['pricing']['models'] = {
  'deepseek/deepseek-v4-flash': { input: 0.3, cachedInput: 0.006, output: 1.2 },
};
