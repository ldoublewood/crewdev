// 用同一份 Dockerfile 构建 E2B 模板。需要环境变量 E2B_API_KEY，使用账号额度：
//   node sandbox/build-e2b-template.mjs [模板名]
import { readFileSync } from 'node:fs';
import { defaultBuildLogger, Template } from 'e2b';

const name = process.argv[2] ?? 'crewdev-sandbox-dev';
const dockerfile = readFileSync(new URL('./Dockerfile', import.meta.url), 'utf8');
const info = await Template.build(Template().fromDockerfile(dockerfile), name, { cpuCount: 2, memoryMB: 2048, onBuildLogs: defaultBuildLogger({ minLevel: 'info' }) });
console.log('模板已构建：', name, info.templateId);
