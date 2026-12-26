import { DockerProvider } from '../src/sandbox/docker.js';
import { E2BProvider } from '../src/sandbox/e2b.js';
import { SandboxGoneError, type SandboxProvider } from '../src/sandbox/types.js';

/** 每个测试进程用自己的命名空间，几组测试才能同时运行。 */
const namespace = `crewdev-test-${process.pid}`;

/** 本机的 Docker 没有 cgroup，资源限制不生效，只能用于开发。 */
export const dockerOptions = { image: 'crewdev-sandbox:dev', namespace, memoryMb: 1024, cpus: 1, pids: 256, allowUnenforcedLimits: true };
export const docker = new DockerProvider(dockerOptions);

const apiKey = process.env['E2B_API_KEY'];

const createE2B = (key: string, maxRunMs?: number) => new E2BProvider({ apiKey: key, template: 'crewdev-sandbox-dev', namespace, maxRunMs });
/** 连续运行上限很短的 E2B，没有选择测试 E2B 时为空。 */
export const shortLivedE2B = apiKey && ['e2b', 'all'].includes(process.env['SANDBOX_PROVIDER'] ?? '') ? createE2B(apiKey, 45_000) : undefined;

/** SANDBOX_PROVIDER=docker | e2b | all，默认只测不花钱的 Docker。 */
export function providersUnderTest(): [string, SandboxProvider][] {
  const wanted = process.env['SANDBOX_PROVIDER'] ?? 'docker';
  const list: [string, SandboxProvider][] = [];
  if (wanted !== 'e2b') list.push(['docker', docker]);
  if (wanted !== 'docker') {
    if (!apiKey) throw new Error('测试 E2B 需要环境变量 E2B_API_KEY');
    list.push(['e2b', createE2B(apiKey)]);
  }
  return list;
}

/** 销毁带有这些标签的沙箱。服务商的列表可能有延迟，仍会列出已经销毁的，所以要容忍找不到。 */
export async function destroyAll(provider: SandboxProvider, labels: Record<string, string>): Promise<void> {
  for (const { id } of await provider.list(labels)) {
    const sandbox = await provider.attach(id).catch((error: unknown) => {
      if (!(error instanceof SandboxGoneError)) throw error;
    });
    await sandbox?.destroy();
  }
}
