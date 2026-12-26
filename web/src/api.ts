import type { ApprovalRequest, BudgetStatus, EngineEvent, TaskMode, UserPrompt } from '../../src/engine/index.js';

export type { EngineEvent, Role, TaskMode } from '../../src/engine/index.js';
export type { Report } from '../../src/engine/report/build-report.js';

export interface Me {
  login: string;
  providers: string[];
  /** 知道价格、因此可以限制费用的模型。 */
  pricedModels: string[];
  installUrl: string;
  /** 演示模式：用模拟的 GitHub，可以不填密钥。 */
  demo: boolean;
}
export interface Repository {
  id: string;
  fullName: string;
  private: boolean;
}
export interface ModelKey {
  provider: string;
  hint: string;
  updatedAt: string;
}
export type TaskStatus = 'queued' | 'preparing' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';
export interface TaskSummary {
  id: string;
  repository: string;
  request: string;
  mode: TaskMode;
  status: TaskStatus;
  cancelRequested: boolean;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}
export type Prompt = { id: string } & (
  | { kind: 'gate'; payload: UserPrompt }
  | { kind: 'approval'; payload: Omit<ApprovalRequest, 'approvalId'> }
  | { kind: 'budget'; payload: BudgetStatus }
  | { kind: 'retry'; payload: { error: string } }
);
export interface Task extends TaskSummary {
  prompts: Prompt[];
  publication: { status: 'pending' | 'published' | 'failed'; number: number | null; url: string | null; error: string | null } | null;
}
export type LogEntry = EngineEvent & { seq: number };

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
  }
}

export async function api<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) }).catch(() => {
    throw new ApiError('连不上服务器，请检查网络后重试', 0, 'NETWORK');
  });
  const isJson = response.headers.get('content-type')?.includes('json');
  const content: unknown = isJson ? await response.json() : await response.text();
  if (response.ok) return content as T;
  const error = isJson ? (content as { error?: { code: string; message: string } }).error : undefined;
  throw new ApiError(error?.message ?? `服务器返回 ${response.status}`, response.status, error?.code ?? '');
}
