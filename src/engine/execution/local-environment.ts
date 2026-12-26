import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { LocalSandbox, type WorkspaceFilesystem } from '@mastra/core/workspace';
import type { ExecutionEnvironment, Isolation, RunOptions, RunResult } from './environment.js';
import { GuardedFilesystem } from './guarded-filesystem.js';
import { killLeftovers, TASK_MARKER } from './leftovers.js';

export interface LocalEnvironmentOptions {
  root: string;
  /** 子进程的 HOME。放在任务数据目录里，既不碰用户的主目录，也能缓存依赖。 */
  home: string;
  /** 同一仓库的任务共用的下载缓存。隔离环境里只有获准联网的命令能写入。 */
  cacheDir: string;
  /** 隔离环境里额外可读的路径。 */
  readOnlyPaths: string[];
  /** 任务目录，用来标记和清理本任务的子进程。 */
  taskDir: string;
  /** 除 PATH、HOME、LANG 外，允许传给子进程的环境变量名。 */
  envNames: string[];
  isolation: 'auto' | 'off';
}

type LocalIsolation = Extract<Isolation, 'none' | 'bwrap' | 'seatbelt'>;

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
    for (const dir of [options.home, options.cacheDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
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

  private static async start(options: LocalEnvironmentOptions, isolation: LocalIsolation): Promise<LocalEnvironment> {
    const env: NodeJS.ProcessEnv = { PATH: process.env['PATH'], HOME: options.home, LANG: process.env['LANG'] ?? 'C.UTF-8', CI: '1', [TASK_MARKER]: options.taskDir };
    Object.assign(env, cacheVariables(options.cacheDir, options.home));
    for (const name of options.envNames) if (process.env[name] !== undefined) env[name] = process.env[name];
    const create = (allowNetwork: boolean) =>
      new LocalSandbox({
        workingDirectory: options.root,
        env,
        isolation,
        nativeSandbox: {
          allowNetwork,
          readOnlyPaths: [...nodeLibraries(), ...options.readOnlyPaths, ...(allowNetwork ? [] : [options.cacheDir])].filter(p => existsSync(p)),
          readWritePaths: [options.home, ...(allowNetwork ? [options.cacheDir] : [])],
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

  async installedCommands(): Promise<ReadonlySet<string>> {
    const dir = join(this.root, 'node_modules', '.bin');
    return new Set(existsSync(dir) ? readdirSync(dir) : []);
  }

  async close(): Promise<void> {
    await Promise.all([this.offline.stop(), this.online.stop()]);
  }
}

/** Mastra 只挂载 node 所在的 bin 目录，而 npm 的实际代码在旁边的 lib/node_modules 里。 */
function nodeLibraries(): string[] {
  return [join(dirname(dirname(process.execPath)), 'lib', 'node_modules')];
}

/** 让各种包管理器把下载内容放进共用缓存。 */
function cacheVariables(cacheDir: string, home: string): NodeJS.ProcessEnv {
  // 必须明确指定：隔离环境里任务目录和 HOME 是两个挂载点，pnpm 默认会因此把缓存放进任务目录。
  const pnpmStore = join(cacheDir, 'pnpm-store');
  return {
    npm_config_cache: join(cacheDir, 'npm'),
    // 普通命令不能写缓存，所以日志放在任务自己的目录里。
    npm_config_logs_dir: join(home, '.npm-logs'),
    npm_config_update_notifier: 'false',
    npm_config_store_dir: pnpmStore,
    pnpm_config_store_dir: pnpmStore,
    COREPACK_HOME: join(cacheDir, 'corepack'),
    YARN_CACHE_FOLDER: join(cacheDir, 'yarn'),
    PIP_CACHE_DIR: join(cacheDir, 'pip'),
    UV_CACHE_DIR: join(cacheDir, 'uv'),
  };
}
