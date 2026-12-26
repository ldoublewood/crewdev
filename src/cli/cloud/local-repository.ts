import { execFileSync } from 'node:child_process';
import { PRODUCT } from '../../product.js';

function git(...args: string[]): string | undefined {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return undefined;
  }
}

/** 从 origin 的地址得出“所有者/仓库名”，支持 https 和 ssh 两种写法。 */
export function parseGitHubUrl(url: string): string | undefined {
  return url.match(/^(?:https:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/)?.[1];
}

/** 当前仓库的情况。云端从 GitHub 上的默认分支开始，所以要告诉用户哪些内容它看不到。 */
export function inspectLocalRepository() {
  const origin = git('remote', 'get-url', 'origin');
  const status = git('status', '--porcelain', '--', ':/', `:(exclude,top)${PRODUCT.configDirName}`);
  return {
    fullName: origin && parseGitHubUrl(origin),
    uncommitted: status ? status.split('\n').length : 0,
    unpushed: Number(git('rev-list', '--count', 'HEAD', '--not', '--remotes=origin') ?? 0),
    branch: git('symbolic-ref', '--short', 'HEAD'),
    defaultBranch: git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD')?.replace(/^origin\//, ''),
  };
}
