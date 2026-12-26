import { createHash, randomInt } from 'node:crypto';
import type { Query } from './database.js';

/** 去掉了容易看错的字母，也没有元音，避免拼出单词。 */
export const CODE_LETTERS = 'BCDFGHJKLMNPQRSTVWXZ';
/** 12 位，约 4000 万亿种组合，猜不到。 */
const CODE_LENGTH = 12;

export function randomLetters(length: number): string {
  return Array.from({ length }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join('');
}

export interface Invite {
  id: number;
  note: string;
  status: 'unused' | 'used' | 'expired' | 'revoked';
  expiresAt: Date;
  /** 使用者的 GitHub 用户名。账号已删除时为空。 */
  usedBy: string | null;
}

/** 用户输入时可能带空格、小写或漏掉连字符，统一后再比较。 */
function hash(code: string): Buffer {
  return createHash('sha256').update(code.toUpperCase().replace(/[^A-Z]/g, '')).digest();
}

/** 生成邀请码。返回值只有这一次能看到，数据库里只有哈希。 */
export async function createInvites(query: Query, { count, days, note }: { count: number; days: number; note: string }): Promise<string[]> {
  const codes = Array.from({ length: count }, () => randomLetters(CODE_LENGTH).replace(/(.{4})(?=.)/g, '$1-'));
  for (const code of codes) await query(`insert into invites (code_hash, note, expires_at) values ($1, $2, now() + $3 * interval '1 day')`, [hash(code), note, days]);
  return codes;
}

export async function listInvites(query: Query): Promise<Invite[]> {
  return query<Invite & Record<string, unknown>>(
    `select i.id, i.note, i.expires_at as "expiresAt", u.login as "usedBy",
       case when i.used_at is not null then 'used' when i.revoked_at is not null then 'revoked' when i.expires_at < now() then 'expired' else 'unused' end as status
     from invites i left join users u on u.id = i.used_by order by i.id`,
  );
}

/** 作废还没有使用的邀请码。已经使用或不存在时返回 false。 */
export async function revokeInvite(query: Query, id: number): Promise<boolean> {
  return (await query('update invites set revoked_at = now() where id = $1 and used_at is null and revoked_at is null returning id', [id])).length > 0;
}

/** 使用邀请码。多人同时使用同一个时，数据库保证只有一个成功。 */
export async function redeemInvite(query: Query, code: string, userId: string): Promise<boolean> {
  const rows = await query('update invites set used_at = now(), used_by = $2 where code_hash = $1 and used_at is null and revoked_at is null and expires_at > now() returning id', [hash(code), userId]);
  return rows.length > 0;
}
