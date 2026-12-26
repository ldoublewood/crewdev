import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { EGRESS_PROXY_SOURCE } from './egress-proxy.js';
import { MAX_OUTPUT_BYTES, quote, toResult, withTimeout } from './exec.js';
import { SANDBOX_ROOT, SandboxGoneError, SandboxUnsafeError, type ExecOptions, type ExecResult, type NetworkPolicy, type Sandbox, type SandboxInfo, type SandboxProvider, type SandboxSpec } from './types.js';

export interface DockerProviderOptions {
  image: string;
  /** 所有名字和标签的前缀。只会操作带这个前缀标签的容器。 */
  namespace: string;
  /** 容器运行时，内测环境必须是 runsc（gVisor）。 */
  runtime?: string;
  memoryMb: number;
  cpus: number;
  pids: number;
  /**
   * 资源限制没有生效时是否仍然继续。只有开发者自己使用时才能设为 true：
   * 没有 cgroup 的 rootless Docker 会忽略这些限制。
   */
  allowUnenforcedLimits: boolean;
}

const PROXY_PORT = 3128;
const PROXY_NAME = 'egress-proxy';
/**
 * 作为 1 号进程维持容器运行。结束全部进程时系统不会结束 1 号进程，bash 还会回收失去父进程的子进程。
 */
const KEEP_ALIVE = `trap 'exit 0' TERM; while :; do sleep 3600 & wait $!; done`;

/**
 * 自建的 Docker 沙箱。直接调用 docker 命令，因此可以指定 gVisor，也可以用 DOCKER_HOST 连接另一台服务器。
 * 普通容器与主机共用内核，不能用来运行陌生人的代码。
 */
export class DockerProvider implements SandboxProvider {
  readonly name = 'docker';
  readonly safeForStrangers = false;

  constructor(private readonly options: DockerProviderOptions) {}

  async create(spec: SandboxSpec): Promise<Sandbox> {
    const { image, namespace, runtime, memoryMb, cpus, pids } = this.options;
    const id = `${namespace}-${randomBytes(6).toString('hex')}`;
    const labels = Object.entries({ ...spec.labels, 'crew.namespace': namespace, 'crew.role': 'sandbox' });
    await this.ensureProxy();
    // 每个沙箱一个内部网络：没有外网出口，也访问不到其他沙箱。
    await docker(['network', 'create', '--internal', '--label', `crew.namespace=${namespace}`, id]);
    const proxy = `http://${PROXY_NAME}:${PROXY_PORT}`;
    const sandbox = new DockerSandbox(id, this.proxyName);
    try {
      await docker([
        'run', '--detach', '--name', id, '--hostname', 'sandbox', '--network', id,
        ...labels.flatMap(([key, value]) => ['--label', `${key}=${value}`]),
        ...(runtime ? ['--runtime', runtime] : []),
        '--user', '1000:1000', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
        '--memory', `${memoryMb}m`, '--memory-swap', `${memoryMb}m`, '--cpus', String(cpus), '--pids-limit', String(pids),
        '--env', `HTTPS_PROXY=${proxy}`, '--env', `https_proxy=${proxy}`, '--env', 'CI=1',
        image, 'bash', '-c', KEEP_ALIVE,
      ]);
      await this.checkLimits(sandbox);
      return sandbox;
    } catch (error) {
      await sandbox.destroy();
      throw error;
    }
  }

  async attach(id: string): Promise<Sandbox> {
    const owner = await docker(['inspect', '--format', '{{index .Config.Labels "crew.namespace"}}', id]).catch(() => undefined);
    if (owner?.trim() !== this.options.namespace) throw new SandboxGoneError(id);
    return new DockerSandbox(id, this.proxyName);
  }

  async list(labels: Record<string, string>): Promise<SandboxInfo[]> {
    const filters = Object.entries({ ...labels, 'crew.namespace': this.options.namespace, 'crew.role': 'sandbox' });
    const out = await docker(['ps', '--all', '--no-trunc', '--format', '{{.Names}}', ...filters.flatMap(([k, v]) => ['--filter', `label=${k}=${v}`])]);
    return Promise.all(
      out.split('\n').filter(Boolean).map(async (id): Promise<SandboxInfo> => {
        const [state, found] = JSON.parse(await docker(['inspect', '--format', '[{{json .State.Running}},{{json .Config.Labels}}]', id])) as [boolean, Record<string, string>];
        return { id, state: state ? 'running' : 'paused', labels: found };
      }),
    );
  }

  /** 移除共用的代理。只用于测试和停机维护。 */
  async shutdown(): Promise<void> {
    await docker(['rm', '--force', this.proxyName]).catch(() => undefined);
    await docker(['network', 'rm', this.proxyName]).catch(() => undefined);
  }

  private get proxyName(): string {
    return `${this.options.namespace}-${PROXY_NAME}`;
  }

  /** 代理由所有沙箱共用，但只在安装依赖时才接入某个沙箱的网络。 */
  private async ensureProxy(): Promise<void> {
    const { image, namespace } = this.options;
    const name = this.proxyName;
    const running = await docker(['inspect', '--format', '{{.State.Running}}', name]).catch(() => '');
    if (running.trim() === 'true') return;
    if (running) {
      await docker(['start', name]);
      return;
    }
    await docker(['network', 'create', '--label', `crew.namespace=${namespace}`, name]).catch(ignoreExisting);
    await docker([
      'run', '--detach', '--name', name, '--network', name, '--init', '--restart', 'unless-stopped',
      '--label', `crew.namespace=${namespace}`, '--user', '1000:1000', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      image, 'node', '--input-type=module', '--eval', EGRESS_PROXY_SOURCE,
    ]).catch(ignoreExisting);
  }

  /** 不相信参数已经生效，进容器里读实际的上限。 */
  private async checkLimits(sandbox: DockerSandbox): Promise<void> {
    if (this.options.allowUnenforcedLimits) return;
    const { stdout } = await sandbox.exec('cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/pids.max', { timeoutMs: 10_000 });
    const [memory, pids] = stdout.trim().split('\n').map(Number);
    if (memory !== this.options.memoryMb * 1024 * 1024 || pids !== this.options.pids) throw new SandboxUnsafeError('内存或进程数限制没有生效');
  }
}

class DockerSandbox implements Sandbox {
  constructor(
    readonly id: string,
    private readonly proxyName: string,
  ) {}

  async exec(command: string, options: ExecOptions): Promise<ExecResult> {
    const started = Date.now();
    const env = Object.entries(options.env ?? {}).flatMap(([key, value]) => ['--env', `${key}=${value}`]);
    const onAbort = () => void this.killProcesses().catch(() => undefined);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      options.signal?.throwIfAborted();
      const { code, stdout, stderr } = await runDocker(['exec', ...env, '--workdir', SANDBOX_ROOT, this.id, ...withTimeout(options.timeoutMs), command]);
      if (code !== 0 && /No such container|is not running/.test(stderr.toString())) throw new SandboxGoneError(this.id);
      return toResult(code, stdout.toString(), stderr.toString(), started, options);
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  async readFile(path: string): Promise<Buffer> {
    const { code, stdout, stderr } = await runDocker(['exec', '--workdir', SANDBOX_ROOT, this.id, 'cat', '--', path], undefined, Infinity);
    if (code !== 0) throw new Error(stderr.toString().trim() || `读取失败：${path}`);
    return stdout;
  }

  async writeFile(path: string, content: Buffer): Promise<void> {
    const script = `mkdir -p -- ${quote(posix.dirname(path))} && cat > ${quote(path)}`;
    const { code, stderr } = await runDocker(['exec', '--interactive', '--workdir', SANDBOX_ROOT, this.id, 'sh', '-c', script], content);
    if (code !== 0) throw new Error(stderr.toString().trim() || `写入失败：${path}`);
  }

  async setNetwork(policy: NetworkPolicy): Promise<void> {
    if (policy === 'packages') await docker(['network', 'connect', '--alias', PROXY_NAME, this.id, this.proxyName]).catch(ignoreExisting);
    else await docker(['network', 'disconnect', '--force', this.id, this.proxyName]).catch(() => undefined);
  }

  async killProcesses(): Promise<void> {
    // -1 表示除 1 号进程和自己之外的全部进程，1 号进程负责让容器保持运行。
    await runDocker(['exec', this.id, 'bash', '-c', 'kill -9 -1']);
  }

  async pause(): Promise<void> {
    await this.setNetwork('offline');
    await docker(['stop', '--time', '2', this.id]);
  }

  async resume(): Promise<void> {
    await this.setNetwork('offline');
    await docker(['start', this.id]);
  }

  async destroy(): Promise<void> {
    await this.setNetwork('offline');
    await docker(['rm', '--force', '--volumes', this.id]).catch(ignoreMissing);
    await docker(['network', 'rm', this.id]).catch(ignoreMissing);
  }
}

function ignoreExisting(error: Error): void {
  if (!/already exists|already in use/i.test(error.message)) throw error;
}

function ignoreMissing(error: Error): void {
  if (!/no such|not found/i.test(error.message)) throw error;
}

async function docker(args: string[]): Promise<string> {
  const { code, stdout, stderr } = await runDocker(args);
  if (code !== 0) throw new Error(`docker ${args[0]}: ${stderr.toString().trim()}`);
  return stdout.toString();
}

function runDocker(args: string[], input?: Buffer, maxBytes = MAX_OUTPUT_BYTES): Promise<{ code: number; stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolve, reject) => {
    // docker 命令行只需要知道连接哪个服务，不把后台的其他环境变量（可能含密钥）传给它。
    const { PATH, HOME, DOCKER_HOST, DOCKER_CERT_PATH, DOCKER_TLS_VERIFY } = process.env;
    const child = spawn('docker', args, { env: { PATH, HOME, DOCKER_HOST, DOCKER_CERT_PATH, DOCKER_TLS_VERIFY }, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = new TailBuffer(maxBytes);
    const stderr = new TailBuffer(MAX_OUTPUT_BYTES);
    child.stdout.on('data', chunk => stdout.push(chunk as Buffer));
    child.stderr.on('data', chunk => stderr.push(chunk as Buffer));
    child.on('error', reject);
    child.stdin.on('error', () => undefined);
    child.on('close', code => resolve({ code: code ?? 137, stdout: stdout.value(), stderr: stderr.value() }));
    child.stdin.end(input);
  });
}

/** 只保留最后若干字节，避免超长输出占满内存。 */
class TailBuffer {
  private chunks: Buffer[] = [];
  private size = 0;

  constructor(private readonly max: number) {}

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size - this.chunks[0]!.length >= this.max) this.size -= this.chunks.shift()!.length;
  }

  value(): Buffer {
    const all = Buffer.concat(this.chunks);
    return all.length > this.max ? all.subarray(all.length - this.max) : all;
  }
}
