import pg from 'pg';
import { MIGRATIONS } from './migrations.js';

export type Query = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]) => Promise<R[]>;

/** 两种访问身份：asUser 受行级安全约束，只能看到这个用户的数据；asSystem 用于登录和工作进程。 */
export class Database {
  readonly pool: pg.Pool;

  constructor(connectionString: string) {
    this.pool = new pg.Pool({ connectionString, max: 20 });
    // 空闲连接断开时 pg 会发出 error 事件，不处理会让进程退出。下次使用时会自动重连。
    this.pool.on('error', () => undefined);
  }

  /** 在一个事务里以用户的身份访问。事务结束后身份自动还原，不会带到下一个请求。 */
  asUser<T>(userId: string, work: (query: Query) => Promise<T>): Promise<T> {
    return this.transaction(async query => {
      await query('set local role crewdev_user');
      await query(`select set_config('crew.user_id', $1, true)`, [userId]);
      return work(query);
    });
  }

  asSystem<T>(work: (query: Query) => Promise<T>): Promise<T> {
    return this.transaction(work);
  }

  /** 更新数据库结构。多个进程同时启动时，只有一个会执行。 */
  async migrate(): Promise<void> {
    await this.transaction(async query => {
      await query('select pg_advisory_xact_lock(727274)');
      await query('create table if not exists schema_migrations (version int primary key, at timestamptz not null default now())');
      const [row] = await query<{ version: number }>('select coalesce(max(version), 0) as version from schema_migrations');
      for (let version = row!.version; version < MIGRATIONS.length; version++) {
        await query(MIGRATIONS[version]!);
        await query('insert into schema_migrations (version) values ($1)', [version + 1]);
      }
    });
  }

  close(): Promise<void> {
    return this.pool.end();
  }

  private async transaction<T>(work: (query: Query) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let broken: Error | undefined;
    try {
      await client.query('begin');
      const result = await work(async <R extends pg.QueryResultRow>(text: string, values?: unknown[]) => (await client.query<R>(text, values)).rows);
      await client.query('commit');
      return result;
    } catch (error) {
      await client.query('rollback').catch((e: Error) => (broken = e));
      throw error;
    } finally {
      client.release(broken);
    }
  }
}
