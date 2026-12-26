import type { WorktreeRecord } from '../store/task-store.js';

export interface FileChange {
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  path: string;
  /** 改名前的路径，其他情况与 path 相同。 */
  oldPath: string;
}

/** 即使仓库没有写 .gitignore，也不应该提交的依赖和缓存目录。 */
export const NEVER_COMMIT = ['node_modules', '.pnpm-store', '__pycache__', '.venv', 'venv', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox'];
export const TRAILER = 'Crew-Task';

/** 任务提交的统一格式。末尾的标记用来在恢复时识别已经完成的开发任务。 */
export function commitMessage(storeId: string, taskId: string, title: string, summary: string): string {
  return `${title.replace(/\s+/g, ' ')}\n\n${summary}\n\n${TRAILER}: ${storeId}/${taskId}`;
}

/**
 * 一个任务的 Git 分支。提交历史始终在可信的一侧，由程序写入；
 * 工作内容可能在本机目录（Worktree），也可能在沙箱里（SandboxRepository）。
 */
export abstract class TaskRepository {
  protected constructor(
    protected readonly storeId: string,
    readonly record: Pick<WorktreeRecord, 'branch' | 'base'>,
  ) {}

  /** 工作内容所在的位置，显示给用户看。 */
  abstract readonly path: string;

  protected abstract git(args: string[], env?: NodeJS.ProcessEnv): Promise<string>;

  /** 有没有未提交的改动，不含依赖和缓存目录。 */
  abstract isDirty(): Promise<boolean>;
  /** 把当前全部改动提交为一个开发任务，返回提交编号。 */
  abstract commitTask(taskId: string, title: string, summary: string): Promise<string>;
  /** 把未提交的改动存成备份引用，然后恢复到最近的提交。没有改动时返回 undefined。 */
  abstract setAside(): Promise<string | undefined>;
  /** 已提交的文件中被改动或删除的。 */
  abstract trackedChanges(): Promise<string[]>;
  abstract untrackedFiles(): Promise<string[]>;
  /** 只留下符合条件的新文件，其余改动存成备份后还原。 */
  abstract keepOnlyNewFiles(allowed: (path: string) => boolean): Promise<{ kept: string[]; tampered: string[]; ref?: string }>;
  /** 丢弃所有未提交的改动。调用前必须确认内容已备份，或者只是重跑命令的产物。 */
  abstract discardChanges(): Promise<void>;
  /** 移除工作内容，分支和提交保留。 */
  abstract remove(): Promise<void>;
  /** 删除没有任何提交的任务分支。 */
  protected abstract deleteBranch(): Promise<void>;

  /** 任务被放弃且没有任何提交时，移除空的分支和工作内容。 */
  async removeIfUnused(): Promise<void> {
    if ((await this.head()) !== this.record.base || (await this.isDirty())) return;
    await this.remove();
    await this.deleteBranch();
  }

  async head(): Promise<string> {
    return (await this.git(['rev-parse', 'HEAD'])).trim();
  }

  async files(): Promise<string[]> {
    return (await this.git(['ls-files', '-z'])).split('\0').filter(Boolean);
  }

  /** 查找某个开发任务已有的提交。进程可能在提交之后、记录进度之前被杀。 */
  async findTaskCommit(taskId: string): Promise<string | undefined> {
    const log = await this.git(['log', `--format=%H %(trailers:key=${TRAILER},valueonly,separator=%x2C)`, `${this.record.base}..HEAD`]);
    return log
      .split('\n')
      .find(line => line.endsWith(` ${this.storeId}/${taskId}`))
      ?.split(' ')[0];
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
}
