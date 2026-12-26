/** 沙箱里代码所在的目录。两种实现保持一致，引擎不需要区分。 */
export const SANDBOX_ROOT = '/workspace';

/** offline：不能联网；packages：只能访问常用的依赖安装源。 */
export type NetworkPolicy = 'offline' | 'packages';

/** 依赖安装源。两种沙箱使用同一份白名单。 */
export const PACKAGE_HOSTS = [
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'repo.yarnpkg.com',
  'pypi.org',
  'files.pythonhosted.org',
  'index.crates.io',
  'static.crates.io',
  'proxy.golang.org',
  'sum.golang.org',
] as const;

export interface SandboxSpec {
  /** 用来查找和清理沙箱，例如任务编号。不能包含用户信息。 */
  labels: Record<string, string>;
}

export interface SandboxInfo {
  id: string;
  state: 'running' | 'paused';
  labels: Record<string, string>;
}

export interface ExecOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  env?: Record<string, string>;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * 一个不可信的执行环境。里面的代码可以修改里面的一切，所以它返回的任何内容都要当作外部输入。
 * 暂停只保证文件保留，不保证进程和内存还在。
 */
export interface Sandbox {
  readonly id: string;
  /** 以普通用户身份在 SANDBOX_ROOT 执行命令。 */
  exec(command: string, options: ExecOptions): Promise<ExecResult>;
  readFile(path: string): Promise<Buffer>;
  /** 写入文件，自动创建上级目录。 */
  writeFile(path: string, content: Buffer): Promise<void>;
  setNetwork(policy: NetworkPolicy): Promise<void>;
  /** 结束沙箱里由命令启动的所有进程。 */
  killProcesses(): Promise<void>;
  pause(): Promise<void>;
  /** 恢复运行。恢复后一定是断网状态。 */
  resume(): Promise<void>;
  /** 可以重复调用。 */
  destroy(): Promise<void>;
}

export interface SandboxProvider {
  readonly name: 'docker' | 'e2b';
  /** 能否安全运行陌生人的代码。为 false 时系统拒绝开启公开注册。 */
  readonly safeForStrangers: boolean;
  /** 新沙箱一定是断网状态。 */
  create(spec: SandboxSpec): Promise<Sandbox>;
  /** 找到已有的沙箱，不改变它的状态。找不到时抛出 SandboxGoneError，绝不悄悄新建。 */
  attach(id: string): Promise<Sandbox>;
  list(labels: Record<string, string>): Promise<SandboxInfo[]>;
}

export class SandboxGoneError extends Error {
  constructor(id: string) {
    super(`沙箱已不存在：${id}`);
    this.name = 'SandboxGoneError';
  }
}

/** 沙箱没有达到安全要求，已被销毁。 */
export class SandboxUnsafeError extends Error {
  constructor(reason: string) {
    super(`沙箱没有达到安全要求：${reason}`);
    this.name = 'SandboxUnsafeError';
  }
}
