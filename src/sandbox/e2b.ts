import { posix } from 'node:path';
import { CommandExitError, NotFoundError, Sandbox as E2B, SandboxNotFoundError, TimeoutError, type SandboxNetworkUpdate } from 'e2b';
import { INLINE_BYTES, INLINE_OUTPUT_BYTES, MAX_OUTPUT_BYTES, quote, toResult, withTimeout } from './exec.js';
import { PACKAGE_HOSTS, SANDBOX_ROOT, SandboxGoneError, SandboxUnsafeError, type ExecOptions, type ExecResult, type NetworkPolicy, type Sandbox, type SandboxInfo, type SandboxProvider, type SandboxSpec } from './types.js';

export interface E2BProviderOptions {
  apiKey: string;
  template: string;
  /** 所有沙箱的标签。只会操作带这个标签的沙箱。 */
  namespace: string;
  /**
   * 没有活动多久后自动暂停，防止漏关。执行命令时会自动续期。
   * 免费档连续运行最长 1 小时，所以不能超过它。
   */
  idleTimeoutMs?: number;
  /** 连续运行多久之前必须暂停一次，默认 55 分钟。 */
  maxRunMs?: number;
}

/** 沙箱内的命令用普通用户执行，只有加固时用 root。 */
const USER = 'node';
/** 即使禁止全部联网，这些地址仍能访问，需要在沙箱内屏蔽。 */
const METADATA_ADDRESSES = ['169.254.169.254', '192.0.2.1'];
const DEFAULT_IDLE_MS = 10 * 60_000;
const MAX_IDLE_MS = 55 * 60_000;
const MAX_RUN_MS = 55 * 60_000;

/** E2B 沙箱：每个沙箱是一台独立的虚拟机。 */
export class E2BProvider implements SandboxProvider {
  readonly name = 'e2b';
  readonly safeForStrangers = true;

  constructor(private readonly options: E2BProviderOptions) {}

  async create(spec: SandboxSpec): Promise<Sandbox> {
    const { apiKey, template, namespace } = this.options;
    const sandbox = await E2B.create(template, {
      apiKey,
      timeoutMs: this.idleTimeoutMs,
      metadata: { ...spec.labels, 'crew.namespace': namespace },
      // 默认是超时销毁，会丢失改动。
      lifecycle: { onTimeout: 'pause' },
      network: { ...networkRules('offline'), allowPublicTraffic: false },
    });
    const result = new E2BSandbox(sandbox, apiKey, this.idleTimeoutMs, this.options.maxRunMs ?? MAX_RUN_MS);
    await result.harden();
    return result;
  }

  async attach(id: string): Promise<Sandbox> {
    const { apiKey, namespace } = this.options;
    const info = await E2B.getInfo(id, { apiKey }).catch(gone(id));
    if (info.metadata['crew.namespace'] !== namespace) throw new SandboxGoneError(id);
    return new E2BSandbox(id, apiKey, this.idleTimeoutMs, this.options.maxRunMs ?? MAX_RUN_MS);
  }

  private get idleTimeoutMs(): number {
    return Math.min(this.options.idleTimeoutMs ?? DEFAULT_IDLE_MS, MAX_IDLE_MS);
  }

  async list(labels: Record<string, string>): Promise<SandboxInfo[]> {
    const { apiKey, namespace } = this.options;
    const pages = E2B.list({ apiKey, query: { metadata: { ...labels, 'crew.namespace': namespace }, state: ['running', 'paused'] } });
    const found: SandboxInfo[] = [];
    while (pages.hasNext) {
      for (const { sandboxId, state, metadata } of await pages.nextItems()) found.push({ id: sandboxId, state: state === 'running' ? 'running' : 'paused', labels: metadata });
    }
    return found;
  }
}

class E2BSandbox implements Sandbox {
  readonly id: string;
  private live: E2B | undefined;
  /** 自动暂停的时间。 */
  private expiresAt = 0;
  /** 在这之前必须暂停一次。 */
  private mustPauseAt = Infinity;
  private refreshing: Promise<void> | undefined;
  private inFlight = 0;
  private policy: NetworkPolicy = 'offline';

  constructor(
    sandbox: E2B | string,
    private readonly apiKey: string,
    private readonly idleMs: number,
    private readonly maxRunMs: number,
  ) {
    this.id = typeof sandbox === 'string' ? sandbox : sandbox.sandboxId;
    if (typeof sandbox !== 'string') this.connected(sandbox);
  }

  async exec(command: string, options: ExecOptions): Promise<ExecResult> {
    options.signal?.throwIfAborted();
    await this.refreshing;
    // 还有其他命令在运行时不能暂停，留到下一次空闲。
    if (Date.now() + options.timeoutMs > this.mustPauseAt && this.inFlight === 0) await (this.refreshing = this.refresh().finally(() => (this.refreshing = undefined)));
    this.inFlight++;
    try {
      return await this.execNow(command, options);
    } finally {
      this.inFlight--;
    }
  }

  private async execNow(command: string, options: ExecOptions): Promise<ExecResult> {
    const started = Date.now();
    const sandbox = this.running();
    await this.extend(options.timeoutMs);
    const onAbort = () => void this.killProcesses().catch(() => undefined);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const line = [...withTimeout(options.timeoutMs), quote(command)].join(' ');
    try {
      const { exitCode, stdout, stderr } = await sandbox.commands
        // 沙箱内部已经计时，这里多留一点余量，只防止连接挂死。
        .run(line, { user: USER, cwd: SANDBOX_ROOT, envs: { CI: '1', ...options.env }, timeoutMs: options.timeoutMs + 30_000 })
        .catch((error: unknown) => {
          if (error instanceof CommandExitError) return error;
          if (error instanceof TimeoutError) return { exitCode: 124, stdout: '', stderr: error.message };
          throw error;
        });
      return toResult(exitCode, stdout.slice(-MAX_OUTPUT_BYTES), stderr.slice(-MAX_OUTPUT_BYTES), started, options);
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  async readFile(path: string): Promise<Buffer> {
    const target = posix.resolve(SANDBOX_ROOT, path);
    // 文件接口一次约 1 秒，命令约 0.3 秒，所以小文件直接走命令。
    const { exitCode, stdout } = await this.exec(`[ "$(stat -L -c %s -- ${quote(target)})" -le ${INLINE_OUTPUT_BYTES} ] && base64 -w0 -- ${quote(target)}`, { timeoutMs: 30_000 });
    if (exitCode === 0) return Buffer.from(stdout, 'base64');
    return Buffer.from(await this.running().files.read(target, { format: 'bytes', user: USER }));
  }

  async writeFile(path: string, content: Buffer): Promise<void> {
    const target = posix.resolve(SANDBOX_ROOT, path);
    if (content.length <= INLINE_BYTES) {
      const { exitCode, stderr } = await this.exec(`mkdir -p -- ${quote(posix.dirname(target))} && printf %s ${content.toString('base64') || "''"} | base64 -d > ${quote(target)}`, { timeoutMs: 30_000 });
      if (exitCode !== 0) throw new Error(stderr.trim() || `写入失败：${path}`);
      return;
    }
    await this.running().files.write(target, new Blob([new Uint8Array(content)]), { user: USER });
  }

  async setNetwork(policy: NetworkPolicy): Promise<void> {
    // 更新是整体替换，漏掉一项就等于放开，所以每次都写全。
    await this.running().updateNetwork(networkRules(policy));
    this.policy = policy;
  }

  async killProcesses(): Promise<void> {
    await this.running().commands.run(`pkill -9 -u ${USER} || true`, { user: 'root', timeoutMs: 15_000 });
  }

  async pause(): Promise<void> {
    // 只留文件：更省，也避免引擎不小心依赖内存里的状态。
    await this.setNetwork('offline');
    await this.running().pause({ mode: 'filesystem' });
    this.live = undefined;
  }

  async resume(): Promise<void> {
    this.connected(await E2B.connect(this.id, { apiKey: this.apiKey, timeoutMs: this.idleMs }).catch(gone(this.id)));
    await this.setNetwork('offline');
    await this.harden();
  }

  async destroy(): Promise<void> {
    await E2B.kill(this.id, { apiKey: this.apiKey });
    this.live = undefined;
  }

  /**
   * 屏蔽元数据地址，并确认普通用户不能提权。重启后路由会消失，所以创建和每次恢复后都要执行。
   * 不达标就销毁，不能带着缺口继续。
   */
  async harden(): Promise<void> {
    try {
      const sandbox = this.running();
      const hosts = PACKAGE_HOSTS.map(host => `1.1.1.1 ${host}`).join('\\n');
      const script = [
        ...METADATA_ADDRESSES.map(ip => `ip route replace blackhole ${ip}/32`),
        // E2B 会把 root 设为空密码，普通用户用 su 就能提权，从而解除上面的屏蔽。锁定 root，并去掉所有能提权的程序。
        'passwd -l root >/dev/null',
        'find / -xdev -perm /6000 -type f -exec chmod ug-s {} +',
        // 没有放行任何域名服务器。E2B 按域名转发，所以映射到任意公网地址即可。
        ': > /etc/resolv.conf',
        `grep -q ${PACKAGE_HOSTS[0]} /etc/hosts || printf '${hosts}\\n' >> /etc/hosts`,
        `mkdir -p ${SANDBOX_ROOT} && chown ${USER}:${USER} ${SANDBOX_ROOT}`,
      ].join(' && ');
      await sandbox.commands.run(script, { user: 'root', timeoutMs: 20_000 });
      const probes = [...METADATA_ADDRESSES.map(ip => `! curl -s -o /dev/null -m 3 http://${ip}/`), '! sudo -n true 2>/dev/null', '! su -c true </dev/null 2>/dev/null', '[ -z "$(find / -xdev -perm /6000 -type f 2>/dev/null)" ]', `[ "$(id -u)" != 0 ]`];
      const { exitCode } = await this.execNow(probes.join(' && '), { timeoutMs: 20_000 });
      if (exitCode !== 0) throw new SandboxUnsafeError('元数据地址仍可访问，或普通用户可以提权');
    } catch (error) {
      await this.destroy().catch(() => undefined);
      throw error;
    }
  }

  /**
   * 连续运行时间快到服务商的上限时，在两条命令之间暂停再恢复，重新计时。文件都会保留，后台进程会结束。
   * 单条命令本身超过上限时没有办法，只能让它从新的计时开始。
   */
  private async refresh(): Promise<void> {
    const { policy } = this;
    await this.pause();
    await this.resume();
    if (policy !== 'offline') await this.setNetwork(policy);
  }

  private connected(sandbox: E2B): void {
    this.live = sandbox;
    this.mustPauseAt = Date.now() + this.maxRunMs;
    this.expiresAt = Date.now() + this.idleMs;
  }

  /** 保证沙箱不会在命令运行途中自动暂停。 */
  private async extend(commandMs: number): Promise<void> {
    const needed = commandMs + 60_000;
    if (this.expiresAt - Date.now() > needed) return;
    const timeoutMs = Math.min(Math.max(this.idleMs, needed + 60_000), MAX_IDLE_MS);
    await this.running().setTimeout(timeoutMs);
    this.expiresAt = Date.now() + timeoutMs;
  }

  private running(): E2B {
    if (!this.live) throw new Error(`沙箱没有在运行：${this.id}`);
    return this.live;
  }
}

function networkRules(policy: NetworkPolicy): SandboxNetworkUpdate {
  return { allowOut: policy === 'packages' ? [...PACKAGE_HOSTS] : [], denyOut: ['0.0.0.0/0'], dnsServers: [] };
}

function gone(id: string): (error: unknown) => never {
  return error => {
    throw error instanceof SandboxNotFoundError || error instanceof NotFoundError ? new SandboxGoneError(id) : error;
  };
}
