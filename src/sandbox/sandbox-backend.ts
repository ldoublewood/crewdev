import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WorkspaceFilesystem } from '@mastra/core/workspace';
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
  /** 代码来源：后台能直接读取的 Git 仓库。 */
  source: string;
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
    return new SandboxEnvironment(sandbox, this.options.provider.name, () => this.suspend(store));
  }

  workspaceId(store: TaskStore): string {
    return store.readSandbox()?.id ?? '';
  }

  countUncommitted(): Promise<number> {
    return countUncommitted(this.options.source);
  }

  async release(store: TaskStore): Promise<void> {
    const saved = store.readSandbox();
    this.live.delete(store.id);
    if (!saved) return;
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
    const sandbox = await current.catch(() => undefined);
    await sandbox?.killProcesses();
    await sandbox?.pause();
  }

  private acquire(store: TaskStore, repository: SandboxRepository): Promise<Sandbox> {
    let current = this.live.get(store.id);
    if (!current) {
      current = this.start(store, repository);
      this.live.set(store.id, current);
      current.catch(() => this.live.delete(store.id));
    }
    return current;
  }

  private async start(store: TaskStore, repository: SandboxRepository): Promise<Sandbox> {
    const { provider } = this.options;
    const saved = store.readSandbox();
    if (saved) {
      try {
        const sandbox = await provider.attach(saved.id);
        if (saved.ready) {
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
    store.writeSandbox({ id: sandbox.id, provider: provider.name, ready: false });
    // 上传要用到沙箱，这时它还没有登记完成，所以先登记再上传。
    this.live.set(store.id, Promise.resolve(sandbox));
    await repository.uploadHead();
    store.writeSandbox({ id: sandbox.id, provider: provider.name, ready: true });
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
    const hasCommit = await git(this.options.source, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).then(() => true, () => false);
    if (hasCommit) await inside('fetch', '--quiet', '--no-tags', this.options.source, 'HEAD');
    const base = hasCommit ? (await inside('rev-parse', 'FETCH_HEAD')).trim() : await emptyCommit(gitDir);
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
    try {
      const result = await this.sandbox.exec(command, { timeoutMs, signal });
      return { ...result, durationMs: Date.now() - started };
    } finally {
      if (network) await this.sandbox.setNetwork('offline');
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

