import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { promisify } from 'node:util';
import { CrewError } from '../errors.js';

const run = promisify(execFile);
const MAX_LISTED_FILES = 200;

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

export async function findRepoRoot(cwd: string): Promise<string> {
  try {
    return realpathSync((await git(cwd, ['rev-parse', '--show-toplevel'])).trimEnd());
  } catch {
    throw new CrewError('NOT_A_GIT_REPO', cwd);
  }
}

/** 给产品经理看的仓库概况：只列已跟踪的文件名，不含文件内容。 */
export async function describeRepo(repoRoot: string): Promise<string> {
  const files = (await git(repoRoot, ['ls-files', '-z'])).split('\0').filter(Boolean);
  if (files.length === 0) return '（空仓库，还没有已跟踪的文件）';
  const rest = files.length - MAX_LISTED_FILES;
  return files.slice(0, MAX_LISTED_FILES).join('\n') + (rest > 0 ? `\n……另有 ${rest} 个文件` : '');
}
