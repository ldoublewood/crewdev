import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { LocalSandbox, type WorkspaceFilesystem } from '@mastra/core/workspace';
import type { ExecutionEnvironment, Isolation, RunOptions, RunResult } from './environment.js';
import { GuardedFilesystem } from './guarded-filesystem.js';
import { killLeftovers, TASK_MARKER } from './leftovers.js';

export interface LocalEnvironmentOptions {
  root: string;
  /** 子进程的 HOME。放在任务数据目录里，既不碰用户的主目录，也能缓存依赖。 */
  home: string;
  /** 隔离环境里额外可读的路径。 */
  readOnlyPaths: string[];
  /** 任务目录，用来标记和清理本任务的子进程。 */
  taskDir: string;
  /** 除 PATH、HOME、LANG 外，允许传给子进程的环境变量名。 */
  envNames: string[];
  isolation: 'auto' | 'off';
}

const MAX_OUTPUT_BYTES = 1024 * 1024;

export class LocalEnvironment implements ExecutionEnvironment {
  private constructor(
    readonly root: string,
    readonly isolation: Isolation,
    private readonly offline: LocalSandbox,
    private readonly online: LocalSandbox,
  ) {}

  static async open(options: LocalEnvironmentOptions): Promise<LocalEnvironment> {
    killLeftovers(options.taskDir);
    mkdirSync(options.home, { recursive: true, mode: 0o700 });
    const detected = LocalSandbox.detectIsolation();
    if (options.isolation === 'auto' && detected.available && detected.backend !== 'none') {
      const isolated = await LocalEnvironment.start(options, detected.backend);
      // 有些系统装了 bwrap 但禁止普通用户使用，实际运行一次才知道。
      const probe = await isolated.offline.executeCommand!('true', [], { timeout: 10_000 });
      if (probe.exitCode === 0) return isolated;
      await isolated.close();
    }
    return LocalEnvironment.start(options, 'none');
  }

  private static async start(options: LocalEnvironmentOptions, isolation: Isolation): Promise<LocalEnvironment> {
    const env: NodeJS.ProcessEnv = { PATH: process.env['PATH'], HOME: options.home, LANG: process.env['LANG'] ?? 'C.UTF-8', CI: '1', [TASK_MARKER]: options.taskDir };
    // 隔离环境里任务目录和 HOME 是两个挂载点，pnpm 会因此把缓存放进任务目录。明确指定到 HOME。
    const store = join(options.home, '.pnpm-store');
    Object.assign(env, { npm_config_store_dir: store, pnpm_config_store_dir: store });
    for (const name of options.envNames) if (process.env[name] !== undefined) env[name] = process.env[name];
    const create = (allowNetwork: boolean) =>
      new LocalSandbox({
        workingDirectory: options.root,
        env,
        isolation,
        nativeSandbox: {
          allowNetwork,
          readOnlyPaths: [...nodeLibraries(), ...options.readOnlyPaths].filter(p => existsSync(p)),
          readWritePaths: [options.home],
          denyWritePaths: [join(options.root, '.git')],
        },
      });
    const [offline, online] = [create(false), create(true)];
    await Promise.all([offline.start(), online.start()]);
    return new LocalEnvironment(options.root, isolation, offline, online);
  }

  filesystem(access: 'read' | 'write', allowPath?: (path: string) => boolean): WorkspaceFilesystem {
    return new GuardedFilesystem({ basePath: this.root, readOnly: access === 'read' }, allowPath);
  }

  async run(command: string, options: RunOptions): Promise<RunResult> {
    const started = Date.now();
    const sandbox = options.network ? this.online : this.offline;
    const result = await sandbox.executeCommand!(command, [], {
      timeout: options.timeoutMs,
      abortSignal: options.signal,
      maxRetainedBytes: MAX_OUTPUT_BYTES,
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut ?? false,
      durationMs: Date.now() - started,
    };
  }

  async close(): Promise<void> {
    await Promise.all([this.offline.stop(), this.online.stop()]);
  }
}

/** Mastra 只挂载 node 所在的 bin 目录，而 npm 的实际代码在旁边的 lib/node_modules 里。 */
function nodeLibraries(): string[] {
  return [join(dirname(dirname(process.execPath)), 'lib', 'node_modules')];
}
