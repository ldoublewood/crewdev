import { existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PRODUCT } from '../../product.js';
import { CrewError } from '../errors.js';
import type { TaskStore, WorktreeRecord } from '../store/task-store.js';
import { git } from './repository.js';
import { commitMessage, NEVER_COMMIT, TaskRepository } from './task-repository.js';

const EXCLUDES = NEVER_COMMIT.map(name => `:(exclude,glob)**/${name}/**`);

/** 一个任务独占的分支和目录。只有它会产生提交，模型不能直接提交。 */
export class Worktree extends TaskRepository {
  private constructor(
    private readonly repoRoot: string,
    private readonly store: TaskStore,
    override readonly record: WorktreeRecord,
  ) {
    super(store.id, record);
  }

  /** 打开任务的工作目录，第一次调用时创建。中途被打断后重复调用是安全的。 */
  static async open(repoRoot: string, store: TaskStore): Promise<Worktree> {
    const saved = store.readWorktree();
    if (saved) {
      if (!existsSync(store.worktreePath) || !existsSync(saved.gitDir)) throw new CrewError('WORKTREE_MISSING', store.worktreePath);
      return new Worktree(repoRoot, store, saved);
    }
    const branch = `${PRODUCT.branchPrefix}/${store.id}`;
    const ref = `refs/heads/${branch}`;
    let base = await tryGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (!base) {
      base = (await tryGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])) ?? (await emptyCommit(repoRoot));
      // 最后一个空参数表示“分支必须还不存在”，绝不覆盖已有的分支。
      await git(repoRoot, ['update-ref', ref, base, '']);
    }
    if (!existsSync(join(store.worktreePath, '.git'))) {
      await git(repoRoot, ['worktree', 'add', '--force', store.worktreePath, branch]);
    }
    const at = store.worktreePath;
    const record: WorktreeRecord = {
      branch,
      base,
      gitDir: realpathSync(resolve(at, (await git(at, ['rev-parse', '--git-dir'])).trim())),
      commonDir: realpathSync(resolve(at, (await git(at, ['rev-parse', '--git-common-dir'])).trim())),
    };
    store.writeWorktree(record);
    return new Worktree(repoRoot, store, record);
  }

  get path(): string {
    return this.store.worktreePath;
  }

  async isDirty(): Promise<boolean> {
    return (await this.git(['status', '--porcelain', '--', '.', ...EXCLUDES])) !== '';
  }

  /** 把当前全部改动提交为一个开发任务，返回提交编号。 */
  async commitTask(taskId: string, title: string, summary: string): Promise<string> {
    await this.git(['add', '-A', '--', '.', ...EXCLUDES]);
    await this.git([...(await this.identity()), 'commit', '--quiet', '--no-verify', '-m', commitMessage(this.store.id, taskId, title, summary)]);
    return this.head();
  }

  /** 把未提交的改动存成备份引用，然后恢复到最近的提交。没有改动时返回 undefined。 */
  async setAside(): Promise<string | undefined> {
    if (!(await this.isDirty())) return undefined;
    // 用临时索引，不影响正常的暂存区。
    const index = { GIT_INDEX_FILE: join(this.store.dir, 'backup-index') };
    await this.git(['read-tree', 'HEAD'], index);
    await this.git(['add', '-A', '--', '.', ...EXCLUDES], index);
    const tree = (await this.git(['write-tree'], index)).trim();
    const commit = (await this.git([...(await this.identity()), 'commit-tree', tree, '-p', 'HEAD', '-m', `backup ${this.store.id}`])).trim();
    const ref = `refs/${PRODUCT.branchPrefix}/backup/${this.store.id}/${Date.now()}`;
    await this.git(['update-ref', ref, commit, '']);
    await this.discardChanges();
    return ref;
  }

  /** 已跟踪文件中被改动或删除的。 */
  async trackedChanges(): Promise<string[]> {
    return (await this.git(['diff', '--name-only', '--no-renames', '-z', 'HEAD'])).split('\0').filter(Boolean);
  }

  async untrackedFiles(): Promise<string[]> {
    return (await this.git(['ls-files', '--others', '--exclude-standard', '-z', '--', '.', ...EXCLUDES])).split('\0').filter(Boolean);
  }

  /** 只留下符合条件的新文件，其余改动存成备份后还原。 */
  async keepOnlyNewFiles(allowed: (path: string) => boolean): Promise<{ kept: string[]; tampered: string[]; ref?: string }> {
    const tampered = await this.trackedChanges();
    const untracked = await this.untrackedFiles();
    const kept = untracked.filter(allowed);
    if (tampered.length === 0 && kept.length === untracked.length) return { kept, tampered };
    const ref = await this.setAside();
    if (ref && kept.length > 0) await this.git(['checkout', '--quiet', ref, '--', ...kept.map(path => `:(literal)${path}`)]);
    return { kept, tampered, ref };
  }

  /** 丢弃所有未提交的改动。调用前必须确认内容已备份，或者只是重跑命令的产物。 */
  async discardChanges(): Promise<void> {
    await this.git(['reset', '--hard', '--quiet', 'HEAD']);
    // 保留依赖目录，免得重新安装。
    await this.git(['clean', '-fdq', ...NEVER_COMMIT.flatMap(name => ['-e', name])]);
  }

  async remove(): Promise<void> {
    await git(this.repoRoot, ['worktree', 'remove', '--force', this.path]);
  }

  protected async deleteBranch(): Promise<void> {
    // 带上旧值：分支若已被别人移动就不会删除。
    await git(this.repoRoot, ['update-ref', '-d', `refs/heads/${this.record.branch}`, this.record.base]);
  }

  /** 明确指定 git 目录，不读取 worktree 里可能被改动的 .git 文件。 */
  protected git(args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
    return git(this.path, args, { GIT_DIR: this.record.gitDir, GIT_WORK_TREE: this.path, ...env });
  }

  /** 用户没有配置 Git 身份时使用产品名，否则提交会失败。 */
  private async identity(): Promise<string[]> {
    const email = await tryGit(this.path, ['config', 'user.email'], { GIT_DIR: this.record.gitDir });
    return email ? [] : ['-c', `user.name=${PRODUCT.name}`, '-c', `user.email=${PRODUCT.name}@localhost`];
  }
}

async function tryGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  try {
    return (await git(cwd, args, env)).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** 空仓库没有可以作为起点的提交，建一个空的，只挂在任务分支上，主分支保持原样。 */
async function emptyCommit(repoRoot: string): Promise<string> {
  const tree = (await git(repoRoot, ['hash-object', '-t', 'tree', '-w', '/dev/null'])).trim();
  const who = ['-c', `user.name=${PRODUCT.name}`, '-c', `user.email=${PRODUCT.name}@localhost`];
  return (await git(repoRoot, [...who, 'commit-tree', tree, '-m', 'Empty starting point'])).trim();
}
