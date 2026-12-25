import { DEMO_MODEL, type CrewConfig } from '../config/config.js';

export interface ModelUsage {
  inputTokens: number;
  /** inputTokens 中命中缓存的部分。 */
  cachedInputTokens: number;
  outputTokens: number;
}

export function hasPrice(model: string, pricing: CrewConfig['pricing']): boolean {
  return model === DEMO_MODEL || model in pricing.models;
}

/** 按配置的价格表计算费用。没有价格时返回 undefined，不猜测。 */
export function costOf(model: string, usage: ModelUsage, pricing: CrewConfig['pricing']): number | undefined {
  if (model === DEMO_MODEL) return 0;
  const price = pricing.models[model];
  if (!price) return undefined;
  const cached = Math.min(usage.cachedInputTokens, usage.inputTokens);
  // 没写缓存价时按普通输入价算，宁可高估。
  const cachedPrice = price.cachedInput ?? price.input;
  return ((usage.inputTokens - cached) * price.input + cached * cachedPrice + usage.outputTokens * price.output) / 1_000_000;
}
