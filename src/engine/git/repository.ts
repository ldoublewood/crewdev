import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { promisify } from 'node:util';
import { PRODUCT } from '../../product.js';
import { CrewError } from '../errors.js';

const run = promisify(execFile);
const MAX_LISTED_FILES = 200;

/**
 * 程序自己执行的 git 都经过这里。关闭钩子和签名：钩子脚本可能就在任务目录里，
 * 被 agent 改过之后会以用户的权限在隔离之外运行；签名则可能弹出密码框卡住流程。
 */
export async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}, timeoutMs = 0): Promise<string> {
  const safe = ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false'];
  try {
    const { stdout } = await run('git', [...safe, ...args], { cwd, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs });
    return stdout;
  } catch (error) {
    const { stderr, message } = error as { stderr?: string; message: string };
    throw new CrewError('GIT_FAILED', `git ${args[0]}: ${stderr?.trim() || message}`);
  }
}

export async function findRepoRoot(cwd: string): Promise<string> {
  try {
    return realpathSync((await git(cwd, ['rev-parse', '--show-toplevel'])).trimEnd());
  } catch {
    throw new CrewError('NOT_A_GIT_REPO', cwd);
  }
}

/** 没有提交的改动数量，不含本工具自己的配置目录。这些改动不会进入任务。 */
export async function countUncommitted(repoRoot: string): Promise<number> {
  const out = await git(repoRoot, ['status', '--porcelain', '--no-renames', '-z', '--', '.', `:(exclude)${PRODUCT.configDirName}`]);
  return out.split('\0').filter(Boolean).length;
}

/** 给产品经理和架构师看的仓库概况：只列文件名，不含文件内容。 */
export function describeFiles(files: string[]): string {
  if (files.length === 0) return '（空仓库，还没有任何文件）';
  const rest = files.length - MAX_LISTED_FILES;
  return files.slice(0, MAX_LISTED_FILES).join('\n') + (rest > 0 ? `\n……另有 ${rest} 个文件` : '');
}

/** 空仓库没有可以作为起点的提交，建一个空的，只挂在任务分支上，主分支保持原样。编号固定是 EMPTY_COMMIT。 */
export async function emptyCommit(repoRoot: string): Promise<string> {
  const tree = (await git(repoRoot, ['hash-object', '-t', 'tree', '-w', '/dev/null'])).trim();
  const [name, email, date] = [PRODUCT.name, `${PRODUCT.name}@localhost`, '2026-01-01T00:00:00Z'];
  const who = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_DATE: date };
  return (await git(repoRoot, ['-c', 'i18n.commitEncoding=UTF-8', 'commit-tree', tree, '-m', 'Empty starting point'], who)).trim();
}
