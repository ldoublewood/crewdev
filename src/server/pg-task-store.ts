import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { TaskStore } from '../engine/store/task-store.js';
import type { EngineEvent } from '../engine/events.js';
import type { Database, Query } from './database.js';

/** 任务已经由其他工作进程接手，或者数据库长时间不可用。这时必须停下，不能再写任何东西。 */
export class LeaseLostError extends Error {
  constructor(taskId: string, reason = '任务已由其他工作进程接手') {
    super(`${taskId}：${reason}`);
    this.name = 'LeaseLostError';
  }
}

export interface PgTaskStoreOptions {
  db: Database;
  taskId: string;
  userId: string;
  leaseToken: string;
  /** 存放任务目录的位置。 */
  tasksDir: string;
  redact: (text: string) => string;
  /** 不能再写入时立即调用一次。 */
  onLost: () => void;
}

const RETRY_DELAYS_MS = [100, 500, 2000];

/**
 * 把任务状态存进 PostgreSQL。
 *
 * 引擎同步读写内存里的副本，写入按顺序排队，每一批在一个事务里保存。因此进程在任何时刻退出，
 * 数据库里都是某一时刻之前的完整状态。每个事务都检查租约，旧进程醒来后写不进任何内容。
 */
export class PgTaskStore extends TaskStore {
  private readonly state = new Map<string, string>();
  private readonly logs = new Map<string, unknown[]>();
  private queue: ((query: Query) => Promise<unknown>)[] = [];
  private writing: Promise<void> | undefined;
  private lost: Error | undefined;

  static async open(options: PgTaskStoreOptions): Promise<PgTaskStore> {
    const dir = join(options.tasksDir, options.taskId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const store = new PgTaskStore(options, dir);
    await options.db.asSystem(async query => {
      for (const { key, value } of await query<{ key: string; value: string }>('select key, value from task_state where task_id = $1', [store.id])) store.state.set(key, value);
      for (const { log, value } of await query<{ log: string; value: string }>('select log, value from task_log where task_id = $1 order by log, seq', [store.id])) store.logOf(log).push(JSON.parse(value));
    });
    return store;
  }

  private constructor(
    private readonly options: PgTaskStoreOptions,
    dir: string,
  ) {
    super(options.taskId, dir);
  }

  /** 等之前的写入全部保存。保存失败时抛错，调用方不能继续。 */
  async flush(): Promise<void> {
    while (this.writing) await this.writing;
    if (this.lost) throw this.lost;
  }

  /** 租约已经确定失效时调用，之后的写入全部丢弃。 */
  abandon(error: Error): void {
    if (this.lost) return;
    this.lost = error;
    this.queue = [];
    this.options.onLost();
  }

  locate(key: string): string {
    return key.replace(/^documents\//, '');
  }

  // 并发由数据库租约控制，不需要另外的锁。
  isLocked(): boolean {
    return true;
  }

  lock(): () => void {
    return () => {};
  }

  protected read(key: string): unknown {
    const value = this.state.get(key);
    return value === undefined ? undefined : JSON.parse(value);
  }

  protected write(key: string, value: unknown): void {
    const text = this.serialize(value);
    if (this.state.get(key) === text) return;
    this.state.set(key, text);
    this.save(query =>
      query('insert into task_state (task_id, user_id, key, value) values ($1, $2, $3, $4) on conflict (task_id, key) do update set value = excluded.value', [this.id, this.options.userId, key, text]),
    );
  }

  protected remove(key: string): void {
    if (!this.state.delete(key)) return;
    this.save(query => query('delete from task_state where task_id = $1 and key = $2', [this.id, key]));
  }

  protected append(log: string, value: unknown): void {
    const text = this.serialize(value);
    const seq = this.logOf(log).push(JSON.parse(text));
    // 连接在提交时断开，会不知道是否已经保存；重试时跳过已有的行。
    this.save(query =>
      query('insert into task_log (task_id, user_id, log, seq, value) values ($1, $2, $3, $4, $5) on conflict do nothing', [this.id, this.options.userId, log, seq, text]),
    );
    const event = value as EngineEvent;
    if (log !== 'events' || event.type !== 'usage') return;
    // 和事件在同一个事务里记账，重试时不会重复计费。能用的模型都有价格，费用不会是未知的。
    this.save(query => query('insert into usage_records (task_id, seq, user_id, model, cost) values ($1, $2, $3, $4, $5) on conflict do nothing', [this.id, seq, this.options.userId, event.model, event.cost ?? 0]));
  }

  protected readLog<T>(log: string): T[] {
    return [...this.logOf(log)] as T[];
  }

  /** 所有内容在保存前统一去掉密钥，作为各处单独处理之外的最后一道保险。 */
  private serialize(value: unknown): string {
    return this.options.redact(JSON.stringify(value));
  }

  private logOf(log: string): unknown[] {
    let entries = this.logs.get(log);
    if (!entries) this.logs.set(log, (entries = []));
    return entries;
  }

  private save(operation: (query: Query) => Promise<unknown>): void {
    if (this.lost) return;
    this.queue.push(operation);
    this.writing ??= this.drain();
  }

  private async drain(): Promise<void> {
    await Promise.resolve(); // 让同一时刻的多个写入合并成一个事务
    while (this.queue.length > 0 && !this.lost) {
      const batch = this.queue;
      this.queue = [];
      await this.commit(batch);
    }
    // 必须紧跟在循环判断之后同步执行，否则刚好在这时加入的写入会没人处理。
    this.writing = undefined;
  }

  private async commit(batch: ((query: Query) => Promise<unknown>)[]): Promise<void> {
    for (let attempt = 0; !this.lost; attempt++) {
      try {
        return await this.options.db.asSystem(async query => {
          await assertLease(query, this.id, this.options.leaseToken);
          for (const operation of batch) await operation(query);
        });
      } catch (error) {
        const delay = RETRY_DELAYS_MS[attempt];
        if (error instanceof LeaseLostError || delay === undefined) {
          return this.abandon(error instanceof LeaseLostError ? error : new LeaseLostError(this.id, `无法保存进度：${(error as Error).message}`));
        }
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }
}

/** 确认租约仍属于自己，并锁住它直到事务结束，防止检查之后、写入之前被接手。 */
export async function assertLease(query: Query, taskId: string, token: string): Promise<void> {
  const rows = await query('select 1 from tasks where id = $1 and lease_token = $2 for update', [taskId, token]);
  if (rows.length === 0) throw new LeaseLostError(taskId);
}
