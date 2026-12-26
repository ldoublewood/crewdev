import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ApprovalRequest, BudgetStatus, EngineEvent, UserPrompt } from '../../engine/index.js';
import { PRODUCT } from '../../product.js';
import type { Messages } from '../messages.js';

export type CloudPrompt = { id: string } & (
  | { kind: 'gate'; payload: UserPrompt }
  | { kind: 'approval'; payload: Omit<ApprovalRequest, 'approvalId'> }
  | { kind: 'budget'; payload: BudgetStatus }
  | { kind: 'retry'; payload: { error: string } }
);

export interface CloudTask {
  id: string;
  status: 'queued' | 'preparing' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';
  error: string | null;
  prompts: CloudPrompt[];
}

export type Update = { type: 'log'; event: EngineEvent & { seq: number } } | { type: 'task'; task: CloudTask };

/** 可以直接显示给用户的错误。 */
export class CloudError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

interface Login {
  server: string;
  token: string;
}

const MAX_RETRIES = 10;

function loginFile(): string {
  return join(process.env[PRODUCT.homeEnvVar] ?? join(homedir(), PRODUCT.homeDirName), 'cloud.json');
}

export function saveLogin(login: Login): void {
  mkdirSync(dirname(loginFile()), { recursive: true, mode: 0o700 });
  // 文件已存在时 mode 不起作用，所以先删除。
  rmSync(loginFile(), { force: true });
  writeFileSync(loginFile(), JSON.stringify(login), { mode: 0o600 });
}

export function readLogin(): Login | undefined {
  try {
    return JSON.parse(readFileSync(loginFile(), 'utf8')) as Login;
  } catch {
    return undefined;
  }
}

export function forgetLogin(): void {
  rmSync(loginFile(), { force: true });
}

/** 访问云端接口。登录令牌只发给登录时的那个服务器。 */
export class CloudClient {
  constructor(
    readonly server: string,
    private readonly m: Messages,
    private readonly token?: string,
  ) {}

  static fromLogin(m: Messages): CloudClient {
    const login = readLogin();
    if (!login) throw new CloudError(m.cloud.notLoggedIn);
    return new CloudClient(login.server, m, login.token);
  }

  async request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const response = await this.send(method, path, body);
    return (await response.json()) as T;
  }

  taskUrl(id: string): string {
    return `${this.server}/tasks/${id}`;
  }

  /** 持续接收进度。断线后从最后收到的序号继续，不会漏掉也不会重复。 */
  async *follow(taskId: string): AsyncGenerator<Update> {
    let after = 0;
    for (let failures = 0; ; ) {
      try {
        const response = await this.send('GET', `/api/tasks/${encodeURIComponent(taskId)}/stream?after=${after}`, undefined, 'text/event-stream');
        for await (const { event, data } of parseEvents(response.body!)) {
          failures = 0;
          const value = JSON.parse(data) as unknown;
          if (event === 'log') {
            const entry = value as EngineEvent & { seq: number };
            after = entry.seq;
            yield { type: 'log', event: entry };
          } else if (event === 'task') yield { type: 'task', task: value as CloudTask };
        }
      } catch (error) {
        // 服务器明确拒绝时重试没有意义；网络问题则继续尝试。
        const refused = error instanceof CloudError && error.status !== undefined && error.status < 500;
        if (refused || ++failures > MAX_RETRIES) throw error;
      }
      await new Promise(done => setTimeout(done, Math.min(500 * 2 ** failures, 15_000)));
    }
  }

  private async send(method: string, path: string, body?: unknown, accept = 'application/json'): Promise<Response> {
    const response = await fetch(`${this.server}${path}`, {
      method,
      redirect: 'error',
      headers: { accept, 'content-type': 'application/json', ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).catch(() => {
      throw new CloudError(this.m.cloud.unreachable(this.server));
    });
    if (response.ok) return response;
    if (response.status === 401) throw new CloudError(this.m.cloud.notLoggedIn, 401);
    const error = (await response.json().catch(() => undefined)) as { error?: { message?: string } } | undefined;
    throw new CloudError(error?.error?.message ?? `HTTP ${response.status}`, response.status);
  }
}

/** 解析服务器推送的内容：每条消息由若干“字段: 值”组成，以空行结束。 */
export async function* parseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: string }> {
  let buffer = '';
  const decoder = new TextDecoder();
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
      const fields = buffer.slice(0, end).split('\n').map(line => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trimStart()] as const);
      buffer = buffer.slice(end + 2);
      const data = fields.filter(([name]) => name === 'data').map(([, value]) => value).join('\n');
      if (data) yield { event: fields.find(([name]) => name === 'event')?.[1] ?? 'message', data };
    }
  }
}
