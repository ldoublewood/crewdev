import { existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PRODUCT } from '../../product.js';
import { CrewError } from '../errors.js';
import type { TaskStore, WorktreeRecord } from '../store/task-store.js';
import { git } from './repository.js';

/** 即使仓库没有写 .gitignore，也不应该提交的依赖和缓存目录。 */
const NEVER_COMMIT = ['node_modules', '.pnpm-store', '__pycache__', '.venv', 'venv', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox'];
const EXCLUDES = NEVER_COMMIT.map(name => `:(exclude,glob)**/${name}/**`);
const TRAILER = 'Crew-Task';

export interface FileChange {
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  path: string;
  /** 改名前的路径，其他情况与 path 相同。 */
  oldPath: string;
}

/** 一个任务独占的分支和目录。只有它会产生提交，模型不能直接提交。 */
export class Worktree {
  private constructor(
    private readonly store: TaskStore,
    readonly record: WorktreeRecord,
  ) {}

  /** 打开任务的工作目录，第一次调用时创建。中途被打断后重复调用是安全的。 */
  static async open(repoRoot: string, store: TaskStore): Promise<Worktree> {
    const saved = store.readWorktree();
    if (saved) {
      if (!existsSync(store.worktreePath) || !existsSync(saved.gitDir)) throw new CrewError('WORKTREE_MISSING', store.worktreePath);
      return new Worktree(store, saved);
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
    return new Worktree(store, record);
  }

  get path(): string {
    return this.store.worktreePath;
  }

  async head(): Promise<string> {
    return (await this.git(['rev-parse', 'HEAD'])).trim();
  }

  async files(): Promise<string[]> {
    return (await this.git(['ls-files', '-z'])).split('\0').filter(Boolean);
  }

  async isDirty(): Promise<boolean> {
    return (await this.git(['status', '--porcelain', '--', '.', ...EXCLUDES])) !== '';
  }

  /** 把当前全部改动提交为一个开发任务，返回提交编号。 */
  async commitTask(taskId: string, title: string, summary: string): Promise<string> {
    await this.git(['add', '-A', '--', '.', ...EXCLUDES]);
    const message = `${title.replace(/\s+/g, ' ')}\n\n${summary}\n\n${TRAILER}: ${this.store.id}/${taskId}`;
    await this.git([...(await this.identity()), 'commit', '--quiet', '--no-verify', '-m', message]);
    return this.head();
  }

  /** 查找某个开发任务已有的提交。进程可能在提交之后、记录进度之前被杀。 */
  async findTaskCommit(taskId: string): Promise<string | undefined> {
    const log = await this.git(['log', `--format=%H %(trailers:key=${TRAILER},valueonly,separator=%x2C)`, `${this.record.base}..HEAD`]);
    return log
      .split('\n')
      .find(line => line.endsWith(` ${this.store.id}/${taskId}`))
      ?.split(' ')[0];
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

  async changedFiles(from: string, to: string): Promise<FileChange[]> {
    const parts = (await this.git(['diff', '--name-status', '-M', '-z', from, to])).split('\0');
    const changes: FileChange[] = [];
    while (parts.length > 1) {
      const code = parts.shift()!;
      const oldPath = parts.shift()!;
      if (code.startsWith('R') || code.startsWith('C')) changes.push({ status: 'renamed', oldPath, path: parts.shift()! });
      else changes.push({ status: code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified', path: oldPath, oldPath });
    }
    return changes;
  }

  /** 某个提交里的文件内容，不存在时返回 undefined。 */
  async fileAt(commit: string, path: string): Promise<string | undefined> {
    try {
      return await this.git(['show', '--no-textconv', `${commit}:${path}`]);
    } catch {
      return undefined;
    }
  }

  /** 任务分支相对起点的完整差异。 */
  diff(): Promise<string> {
    return this.git(['diff', '--no-ext-diff', '--no-textconv', this.record.base, 'HEAD']);
  }

  /** 任务分支上的全部提交，从旧到新。 */
  async commits(): Promise<string[]> {
    return (await this.git(['rev-list', '--reverse', `${this.record.base}..HEAD`])).split('\n').filter(Boolean);
  }

  /** 移除工作目录，分支和提交保留。 */
  async remove(repoRoot: string): Promise<void> {
    await git(repoRoot, ['worktree', 'remove', '--force', this.path]);
  }

  /** 任务被放弃且没有任何提交时，移除空的分支和目录。 */
  async removeIfUnused(repoRoot: string): Promise<void> {
    if ((await this.head()) !== this.record.base || (await this.isDirty())) return;
    await this.remove(repoRoot);
    // 带上旧值：分支若已被别人移动就不会删除。
    await git(repoRoot, ['update-ref', '-d', `refs/heads/${this.record.branch}`, this.record.base]);
  }

  /** 明确指定 git 目录，不读取 worktree 里可能被改动的 .git 文件。 */
  private git(args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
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
