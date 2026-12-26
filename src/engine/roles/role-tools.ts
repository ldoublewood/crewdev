import { createTool } from '@mastra/core/tools';
import { Workspace, WORKSPACE_TOOLS } from '@mastra/core/workspace';
import { z } from 'zod';
import type { ApprovalRequest } from '../approvals.js';
import type { Role } from '../config/config.js';
import type { CommandRunner } from '../execution/command-runner.js';
import type { ExecutionEnvironment } from '../execution/environment.js';

const { FILESYSTEM } = WORKSPACE_TOOLS;
const READ_TOOLS = [FILESYSTEM.READ_FILE, FILESYSTEM.LIST_FILES, FILESYSTEM.GREP, FILESYSTEM.FILE_STAT];
/** 不含删除和打补丁：删除要先经过用户同意，由下面的 delete_file 提供。 */
const WRITE_TOOLS = [FILESYSTEM.WRITE_FILE, FILESYSTEM.EDIT_FILE, FILESYSTEM.MKDIR];

export const FILE_WRITE_TOOL_NAMES: readonly string[] = [FILESYSTEM.WRITE_FILE, FILESYSTEM.EDIT_FILE];

/** 角色的文件工具。只读角色拿到的文件系统本身就拒绝写入，而不只是隐藏写入工具。 */
export function createRoleWorkspace(env: ExecutionEnvironment, access: 'read' | 'write'): Workspace {
  const enabled = access === 'write' ? [...READ_TOOLS, ...WRITE_TOOLS] : READ_TOOLS;
  return new Workspace({
    filesystem: env.filesystem(access),
    tools: { enabled: false, ...Object.fromEntries(enabled.map(name => [name, { enabled: true }])) },
  });
}

/** 测试员可以读全部文件，但只能写 allowPath 允许的文件。 */
export function createTesterWorkspace(env: ExecutionEnvironment, allowPath: (path: string) => boolean): Workspace {
  const enabled = [...READ_TOOLS, FILESYSTEM.WRITE_FILE, FILESYSTEM.EDIT_FILE];
  return new Workspace({
    filesystem: env.filesystem('write', allowPath),
    tools: { enabled: false, ...Object.fromEntries(enabled.map(name => [name, { enabled: true }])) },
  });
}

export function createCommandTool(role: Role, runner: CommandRunner) {
  return createTool({
    id: 'run_command',
    description: '在任务目录里执行一条 shell 命令，返回执行日志编号、退出码和输出。退出码会自动记录，不要追加 echo $?；运行测试时单独执行一条命令，不要接管道或其他命令，否则记录到的不是测试的退出码。安装依赖、联网、删除文件需要用户同意；提交代码由程序完成。',
    inputSchema: z.object({
      command: z.string().trim().min(1),
      timeoutSeconds: z.number().int().min(1).max(3600).optional(),
    }),
    execute: ({ command, timeoutSeconds }) => runner.run(role, command, timeoutSeconds),
  });
}

export function createDeleteTool(role: Role, runner: CommandRunner, env: ExecutionEnvironment) {
  return createTool({
    id: 'delete_file',
    description: '删除任务目录里的一个文件，需要用户同意。',
    inputSchema: z.object({ path: z.string().min(1) }),
    execute: ({ path }) => deleteFile(role, runner, env, path),
  });
}

async function deleteFile(role: Role, runner: CommandRunner, env: ExecutionEnvironment, path: string): Promise<string> {
  const refusal = await runner.approveDelete(role, path);
  if (refusal) return refusal;
  await env.filesystem('write').deleteFile(path);
  return `已删除 ${path}`;
}

/** 执行上次运行时请求过、用户现在已经答复的操作，返回给模型看的文字。 */
export async function carryOut(request: Omit<ApprovalRequest, 'approvalId'>, runner: CommandRunner, env: ExecutionEnvironment): Promise<string> {
  const { role, kind, command, timeoutSeconds } = request;
  if (kind === 'command') return runner.run(role, command, timeoutSeconds);
  try {
    return await deleteFile(role, runner, env, command.slice('delete '.length));
  } catch (error) {
    return `删除失败：${error instanceof Error ? error.message : String(error)}`;
  }
}
