import type { Role } from './config/config.js';

/** 引擎在执行前请求用户同意的操作。 */
export interface ApprovalRequest {
  approvalId: string;
  role: Role;
  kind: 'command' | 'delete';
  command: string;
  reasons: string[];
  /** 同意后是否会放开网络。 */
  network: boolean;
  timeoutSeconds?: number;
  /** 程序复核测试员的命令时，原来那条执行日志的编号。 */
  recheckOf?: string;
}

export type ApprovalAnswer =
  | { decision: 'once' }
  /** 本任务内，完全相同的命令不再询问。 */
  | { decision: 'always' }
  | { decision: 'deny'; feedback?: string };
