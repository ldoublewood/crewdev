import { getProviderConfig, type MastraModelConfig } from '@mastra/core/llm';
import { DEMO_MODEL, type Role } from '../config/config.js';
import { CrewError } from '../errors.js';
import { createDemoModel } from './demo-model.js';

/** 把“供应商/模型”解析成可用的模型，并提前确认密钥存在。密钥由 Mastra 直接从环境变量读取。 */
export function resolveModel(role: Role, model: string): MastraModelConfig {
  if (model === DEMO_MODEL) return createDemoModel(role);
  const provider = getProviderConfig(model.slice(0, model.indexOf('/')));
  if (!provider) throw new CrewError('MODEL_UNSUPPORTED', `${role}: ${model}`);
  const names = [provider.apiKeyEnvVar].flat();
  if (!names.some(name => process.env[name])) throw new CrewError('API_KEY_MISSING', `${role}: ${model} → ${names.join(' / ')}`);
  return model as MastraModelConfig;
}

/** 生成一个把环境变量中的密钥替换掉的函数，用在写日志和发给模型之前。 */
export function createRedactor(env: NodeJS.ProcessEnv = process.env): (text: string) => string {
  const secrets = Object.entries(env)
    .filter(([name, value]) => /KEY|TOKEN|SECRET|PASSW|CREDENTIAL/i.test(name) && value && value.length >= 8)
    .map(([, value]) => value!)
    // 先替换长的，避免一个密钥是另一个的前缀时留下残余。
    .sort((a, b) => b.length - a.length);
  return text => secrets.reduce((result, secret) => result.replaceAll(secret, '[已隐藏]'), text);
}
