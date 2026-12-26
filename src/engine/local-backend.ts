import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { CrewConfig } from './config/config.js';
import type { ExecutionEnvironment } from './execution/environment.js';
import { killLeftovers } from './execution/leftovers.js';
import { LocalEnvironment } from './execution/local-environment.js';
import { countUncommitted } from './git/repository.js';
import { Worktree } from './git/worktree.js';
import type { TaskStore } from './store/task-store.js';
import type { WorkspaceBackend } from './workspace-backend.js';

/** 在本机的 git worktree 里进行任务。 */
export class LocalBackend implements WorkspaceBackend {
  constructor(
    private readonly repoRoot: string,
    private readonly cacheDir: string,
  ) {}

  hasRepository(store: TaskStore): boolean {
    return store.readWorktree() !== undefined;
  }

  hasFiles(store: TaskStore): boolean {
    return existsSync(store.worktreePath) && this.hasRepository(store);
  }

  openRepository(store: TaskStore): Promise<Worktree> {
    return Worktree.open(this.repoRoot, store);
  }

  openEnvironment(store: TaskStore, repository: Worktree, config: CrewConfig): Promise<ExecutionEnvironment> {
    const { isolation, readOnlyPaths, env } = config.commands;
    return LocalEnvironment.open({
      root: repository.path,
      taskDir: store.dir,
      home: join(store.dir, 'home'),
      cacheDir: this.cacheDir,
      // 只读的 git 命令要用到仓库的 .git 目录。
      readOnlyPaths: [repository.record.commonDir, ...readOnlyPaths],
      envNames: env,
      isolation,
    });
  }

  workspaceId(store: TaskStore): string {
    return store.worktreePath;
  }

  countUncommitted(): Promise<number> {
    return countUncommitted(this.repoRoot);
  }

  async release(): Promise<void> {
    // 工作目录留给用户查看，由 clean 命令清理。
  }

  async clean(store: TaskStore): Promise<string | undefined> {
    killLeftovers(store.dir);
    let backupRef: string | undefined;
    if (this.hasFiles(store)) {
      const worktree = await this.openRepository(store);
      backupRef = await worktree.setAside();
      await worktree.remove();
    }
    for (const name of ['worktree', 'home']) rmSync(join(store.dir, name), { recursive: true, force: true });
    return backupRef;
  }
}
