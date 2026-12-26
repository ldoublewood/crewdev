import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WorkspaceFilesystem } from '@mastra/core/workspace';
import { CrewError } from '../engine/errors.js';
import type { ExecutionEnvironment, RunOptions, RunResult } from '../engine/execution/environment.js';
import { countUncommitted, emptyCommit, git } from '../engine/git/repository.js';
import type { TaskStore, WorktreeRecord } from '../engine/store/task-store.js';
import type { WorkspaceBackend } from '../engine/workspace-backend.js';
import { PRODUCT } from '../product.js';
import { SandboxFilesystem } from './sandbox-filesystem.js';
import { SandboxRepository } from './sandbox-repository.js';
import { SANDBOX_ROOT, SandboxGoneError, type Sandbox, type SandboxProvider } from './types.js';

export interface SandboxBackendOptions {
  provider: SandboxProvider;
  source: CodeSource;
  /** 是否仍由当前进程负责这个任务。被其他进程接手后，不能再暂停它正在使用的沙箱。 */
  isOwner?: () => Promise<boolean>;
}

/** 任务的代码从哪里来。 */
export interface CodeSource {
  /** 把起点提交取进可信仓库，返回提交编号。空仓库返回 undefined。 */
  fetchInto(gitDir: string): Promise<string | undefined>;
  /** 用户没有提交、因此不会进入任务的改动数量。 */
  countUncommitted(): Promise<number>;
}

/** 后台能直接读取的 Git 仓库。 */
export function localSource(repoRoot: string): CodeSource {
  return {
    async fetchInto(gitDir) {
      const hasCommit = await git(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).then(() => true, () => false);
      if (!hasCommit) return undefined;
      await git(gitDir, ['fetch', '--quiet', '--no-tags', repoRoot, 'HEAD'], { GIT_DIR: gitDir });
      return (await git(gitDir, ['rev-parse', 'FETCH_HEAD'], { GIT_DIR: gitDir })).trim();
    },
    countUncommitted: () => countUncommitted(repoRoot),
  };
}

/** 在云端沙箱里进行任务。提交历史留在后台的可信仓库，沙箱里没有任何密钥。 */
export class SandboxBackend implements WorkspaceBackend {
  /** 正在运行的沙箱。没有列在这里的，可能暂停着，也可能不存在。 */
  private readonly live = new Map<string, Promise<Sandbox>>();

  constructor(private readonly options: SandboxBackendOptions) {}

  hasRepository(store: TaskStore): boolean {
    return store.readWorktree() !== undefined;
  }

  hasFiles(store: TaskStore): boolean {
    return store.readSandbox() !== undefined && this.hasRepository(store);
  }

  async openRepository(store: TaskStore): Promise<SandboxRepository> {
    const record = store.readWorktree() ?? (await this.createTrustedRepository(store));
    const repository: SandboxRepository = new SandboxRepository(store, record, () => this.acquire(store, repository));
    return repository;
  }

  async openEnvironment(store: TaskStore, repository: SandboxRepository): Promise<ExecutionEnvironment> {
    const sandbox = await this.acquire(store, repository);
    return new SandboxEnvironment(sandbox, this.options.provider.name, () => this.suspend(store), () => this.isOwner());
  }

  workspaceId(store: TaskStore): string {
    return store.readSandbox()?.workspace ?? store.readParked()?.workspace ?? '';
  }

  takeNotice(store: TaskStore): string | undefined {
    const saved = store.readSandbox();
    if (!saved?.rebuilt) return undefined;
    store.writeSandbox({ ...saved, rebuilt: false });
    return '执行环境重建过：文件改动都还在，但已安装的依赖和正在运行的进程没有了，需要时请重新安装或启动。';
  }

  /** 等待太久时收起工作内容：把改动存进可信仓库，然后销毁沙箱。之后可以重建环境继续。 */
  async park(store: TaskStore): Promise<void> {
    const saved = store.readSandbox();
    if (!saved?.ready) return this.release(store);
    const ref = await (await this.openRepository(store)).setAside();
    store.writeParked({ workspace: saved.workspace, ref });
    await store.flush();
    await this.release(store);
  }

  countUncommitted(): Promise<number> {
    return this.options.source.countUncommitted();
  }

  async release(store: TaskStore): Promise<void> {
    const saved = store.readSandbox();
    this.live.delete(store.id);
    if (!saved || !(await this.isOwner())) return;
    try {
      await (await this.options.provider.attach(saved.id)).destroy();
    } catch (error) {
      if (!(error instanceof SandboxGoneError)) throw error;
    }
    store.clearSandbox();
  }

  async clean(store: TaskStore): Promise<string | undefined> {
    const backup = this.hasFiles(store) ? await (await this.openRepository(store)).setAside() : undefined;
    await this.release(store);
    return backup;
  }

  /** 等待用户时暂停沙箱，不再产生费用。 */
  private async suspend(store: TaskStore): Promise<void> {
    const current = this.live.get(store.id);
    this.live.delete(store.id);
    // 任务已经结束、沙箱已销毁时没有可以暂停的。
    if (!current || !store.readSandbox()) return;
    if (!(await this.isOwner())) return;
    const sandbox = await current.catch(() => undefined);
    await sandbox?.killProcesses();
    await sandbox?.pause();
  }

  private async isOwner(): Promise<boolean> {
    // 无法确认时当作已经不是，宁可留给定期清理，也不影响别人。
    return this.options.isOwner ? this.options.isOwner().catch(() => false) : true;
  }

  private acquire(store: TaskStore, repository: SandboxRepository): Promise<Sandbox> {
    let current = this.live.get(store.id);
    if (!current) {
      current = this.start(store, repository).catch((error: unknown) => {
        if (error instanceof CrewError) throw error;
        throw new CrewError('ENVIRONMENT_ERROR', `沙箱：${error instanceof Error ? error.message : String(error)}`);
      });
      this.live.set(store.id, current);
      current.catch(() => this.live.delete(store.id));
    }
    return current;
  }

  private async start(store: TaskStore, repository: SandboxRepository): Promise<Sandbox> {
    const { provider } = this.options;
    const saved = store.readSandbox();
    const parked = store.readParked();
    if (saved) {
      try {
        const sandbox = await provider.attach(saved.id);
        // 有收起的内容时，以它为准：说明上次在收起或重建的途中退出，沙箱里可能不完整。
        if (saved.ready && !parked) {
          await sandbox.resume();
          return sandbox;
        }
        // 上次在上传代码的过程中退出，内容不完整，重新来。
        await sandbox.destroy();
      } catch (error) {
        // 沙箱没了就从最近的可信提交重建，未提交的改动会丢失，由流程重做那个任务。
        if (!(error instanceof SandboxGoneError)) throw error;
      }
      store.clearSandbox();
    }
    const sandbox = await provider.create({ labels: { 'crew.task': store.id } });
    const record = { id: sandbox.id, provider: provider.name, workspace: parked?.workspace ?? sandbox.id };
    store.writeSandbox({ ...record, ready: false });
    // 上传要用到沙箱，这时它还没有登记完成，所以先登记再上传。
    this.live.set(store.id, Promise.resolve(sandbox));
    await repository.uploadHead();
    if (parked?.ref) await repository.restore(parked.ref);
    store.writeSandbox({ ...record, ready: true, rebuilt: parked !== undefined });
    store.clearParked();
    return sandbox;
  }

  /** 建立没有工作目录的可信仓库，只取当前提交。 */
  private async createTrustedRepository(store: TaskStore): Promise<WorktreeRecord> {
    const gitDir = join(store.dir, 'repo.git');
    await git(store.dir, ['init', '--quiet', '--bare', gitDir]);
    const inside = (...args: string[]) => git(gitDir, args, { GIT_DIR: gitDir });
    // 仓库里的 .gitattributes 可能让导出时漏掉文件或替换内容，用优先级最高的设置关掉。
    mkdirSync(join(gitDir, 'info'), { recursive: true });
    writeFileSync(join(gitDir, 'info', 'attributes'), '* -export-ignore -export-subst\n');
    const base = (await this.options.source.fetchInto(gitDir)) ?? (await emptyCommit(gitDir));
    const branch = `${PRODUCT.branchPrefix}/${store.id}`;
    await inside('update-ref', `refs/heads/${branch}`, base);
    await inside('symbolic-ref', 'HEAD', `refs/heads/${branch}`);
    const record = { branch, base, gitDir, commonDir: gitDir };
    store.writeWorktree(record);
    return record;
  }
}

class SandboxEnvironment implements ExecutionEnvironment {
  readonly root = SANDBOX_ROOT;
  /** 只有联网安装之后才会变化，缓存起来减少往返。 */
  private commands: ReadonlySet<string> | undefined;

  constructor(
    private readonly sandbox: Sandbox,
    readonly isolation: 'docker' | 'e2b',
    private readonly suspend: () => Promise<void>,
    private readonly isOwner: () => Promise<boolean>,
  ) {}

  filesystem(access: 'read' | 'write', allowPath?: (path: string) => boolean): WorkspaceFilesystem {
    return new SandboxFilesystem(this.sandbox, access === 'read', allowPath);
  }

  async run(command: string, { timeoutMs, network, signal }: RunOptions): Promise<RunResult> {
    const started = Date.now();
    if (network) {
      // 联网是对整个沙箱放开的，先结束之前留下的进程，避免它们趁机联网。
      this.commands = undefined;
      await this.sandbox.killProcesses();
      await this.sandbox.setNetwork('packages');
    }
    // 中止命令会结束沙箱里的全部进程。如果任务已由其他后台进程接手，那些进程是对方的，不能动。
    const stop = new AbortController();
    const onAbort = () => void this.isOwner().then(owner => owner && stop.abort());
    if (signal.aborted) stop.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
    try {
      const result = await this.sandbox.exec(command, { timeoutMs, signal: stop.signal });
      return { ...result, durationMs: Date.now() - started };
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (network && (await this.isOwner())) await this.sandbox.setNetwork('offline');
    }
  }

  async installedCommands(): Promise<ReadonlySet<string>> {
    if (this.commands) return this.commands;
    const { stdout } = await this.sandbox.exec('ls node_modules/.bin 2>/dev/null; true', { timeoutMs: 30_000 });
    return (this.commands = new Set(stdout.split('\n').filter(Boolean)));
  }

  close(): Promise<void> {
    return this.suspend();
  }
}

