import type { WorkspaceFilesystem } from '@mastra/core/workspace';

/** docker 和 e2b 是云端沙箱，其余是本机的系统隔离。 */
export type Isolation = 'none' | 'bwrap' | 'seatbelt' | 'docker' | 'e2b';

export interface RunOptions {
  timeoutMs: number;
  /** 是否允许联网。没有系统隔离时无法阻止联网。 */
  network: boolean;
  signal: AbortSignal;
}

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

/**
 * 任务的执行环境：文件和命令都经过这里。第一版是本机实现，以后云端沙箱提供另一种实现。
 * 它只负责执行和边界；命令分级、用户确认和执行日志在它之上，换实现时不变。
 */
export interface ExecutionEnvironment {
  readonly isolation: Isolation;
  readonly root: string;
  /** allowPath 进一步限制可以写哪些文件，参数是相对任务目录的路径。 */
  filesystem(access: 'read' | 'write', allowPath?: (path: string) => boolean): WorkspaceFilesystem;
  run(command: string, options: RunOptions): Promise<RunResult>;
  /** 依赖里已经安装的命令名，例如 node_modules/.bin 里的 vitest。 */
  installedCommands(): Promise<ReadonlySet<string>>;
  /** 结束所有还在运行的命令。 */
  close(): Promise<void>;
}
