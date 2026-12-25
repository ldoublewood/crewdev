import { realpath } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { LocalFilesystem, type LocalFilesystemOptions } from '@mastra/core/workspace';

type Fs = LocalFilesystem;

/**
 * 在 Mastra 的目录边界检查之上，再禁止修改 .git。
 * worktree 里的 .git 是一个指向真实仓库的文件，改掉它就能让后续的 git 命令作用到别处。
 */
export class GuardedFilesystem extends LocalFilesystem {
  constructor(
    options: LocalFilesystemOptions,
    private readonly allowPath: (path: string) => boolean = () => true,
  ) {
    super(options);
  }

  override async writeFile(...args: Parameters<Fs['writeFile']>) {
    await this.guard(args[0]);
    return super.writeFile(...args);
  }
  override async appendFile(...args: Parameters<Fs['appendFile']>) {
    await this.guard(args[0]);
    return super.appendFile(...args);
  }
  override async deleteFile(...args: Parameters<Fs['deleteFile']>) {
    await this.guard(args[0], true);
    return super.deleteFile(...args);
  }
  override async rmdir(...args: Parameters<Fs['rmdir']>) {
    await this.guard(args[0], true);
    return super.rmdir(...args);
  }
  override async mkdir(...args: Parameters<Fs['mkdir']>) {
    await this.guard(args[0], false, false);
    return super.mkdir(...args);
  }
  override async copyFile(...args: Parameters<Fs['copyFile']>) {
    await this.guard(args[1]);
    return super.copyFile(...args);
  }
  override async moveFile(...args: Parameters<Fs['moveFile']>) {
    await this.guard(args[0], true);
    await this.guard(args[1]);
    return super.moveFile(...args);
  }

  private async guard(path: string, removes = false, checkAllowed = true): Promise<void> {
    const root = await realpath(this.basePath);
    // 字面路径和解析符号链接之后的路径都要检查。
    for (const target of [resolve(this.basePath, path), await resolveLinks(resolve(this.basePath, path))]) {
      for (const base of [this.basePath, root]) {
        const rel = relative(base, target);
        if (rel.split('/').some(part => part.toLowerCase() === '.git')) throw new Error(`不允许修改 .git：${path}`);
        if (checkAllowed && !rel.startsWith('..') && !this.allowPath(rel)) throw new Error(`没有权限修改这个文件：${path}`);
        if (removes && rel === '') throw new Error('不允许删除或移动任务目录本身');
      }
    }
  }
}

/** 解析符号链接；路径还不存在时，解析最近的已存在的上级目录。 */
async function resolveLinks(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(await resolveLinks(parent), basename(path));
  }
}
