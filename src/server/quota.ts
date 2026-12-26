import { z } from 'zod';
import type { Query } from './database.js';

/** 模型费用由平台支付，每个用户有一个累计的金额上限（美元），用完为止，不会自动恢复。 */
export interface Quota {
  limit: number;
  used: number;
}

/** 没有单独设置的用户使用的额度，来自环境变量 USER_QUOTA_USD。 */
export const defaultQuotaSchema = z.coerce.number().min(0).max(1_000_000).default(10);

export const QUOTA_EXHAUSTED = '试用额度已用完。请联系管理员增加额度，之后可以从停下的地方继续';

const USED = 'coalesce((select sum(cost) from usage_records where user_id = u.id), 0)::float8';

export async function readQuota(query: Query, userId: string, defaultLimit: number): Promise<Quota> {
  const [row] = await query<Quota & Record<string, unknown>>(`select coalesce(u.quota::float8, $2::float8) as "limit", ${USED} as used from users u where u.id = $1`, [userId, defaultLimit]);
  // 账号已经不存在时按没有额度处理。
  return row ?? { limit: 0, used: 0 };
}

export function isExhausted({ limit, used }: Quota): boolean {
  return used >= limit;
}

export interface UserUsage extends Quota {
  login: string;
  tasks: number;
  /** 使用默认额度，没有单独设置。 */
  isDefault: boolean;
}

export async function listUsage(query: Query, defaultLimit: number): Promise<UserUsage[]> {
  return query<UserUsage & Record<string, unknown>>(
    `select u.login, coalesce(u.quota::float8, $1::float8) as "limit", u.quota is null as "isDefault", ${USED} as used,
       (select count(*)::int from tasks where user_id = u.id) as tasks
     from users u order by used desc, u.login`,
    [defaultLimit],
  );
}

/** 单独设置某个用户的额度，null 表示恢复为默认。返回匹配的用户数，不是 1 时没有修改。 */
export async function setQuota(query: Query, login: string, limit: number | null): Promise<number> {
  const users = await query<{ id: string }>('select id from users where lower(login) = lower($1) for update', [login]);
  // GitHub 用户名可以改名后被别人使用，旧记录要等对方下次登录才更新，所以可能重复。
  if (users.length !== 1) return users.length;
  await query('update users set quota = $2 where id = $1', [users[0]!.id, limit]);
  await query(`insert into audit_log (user_id, action, detail) values ($1, 'quota.set', $2)`, [users[0]!.id, limit === null ? 'default' : String(limit)]);
  return 1;
}
