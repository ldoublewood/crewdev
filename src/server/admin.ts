#!/usr/bin/env node
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { z } from 'zod';
import { Database } from './database.js';
import { createInvites, listInvites, revokeInvite, type Invite } from './invites.js';
import { defaultQuotaSchema, listUsage, setQuota } from './quota.js';

const USAGE = `用法：
  crewdev-admin invite create [--count 数量] [--days 有效天数] [--note 备注]   生成邀请码，默认 1 个、30 天
  crewdev-admin invite list                                                   查看全部邀请码的使用情况
  crewdev-admin invite revoke <编号>                                          作废还没有使用的邀请码
  crewdev-admin user list                                                     查看每个用户的用量和额度（美元）
  crewdev-admin user quota <GitHub 用户名> <金额|default>                     设置某个用户的总额度，0 表示停用，default 恢复默认`;
const STATUS: Record<Invite['status'], string> = { unused: '未使用', used: '已使用', expired: '已过期', revoked: '已作废' };

/** 管理命令，在后台所在的机器上运行。能运行它的人本来就能访问数据库，所以不需要另外登录。 */
async function main(args: string[], db: Database): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { count: { type: 'string', default: '1' }, days: { type: 'string', default: '30' }, note: { type: 'string', default: '' } } });
  const [subject, action, target, ...extra] = positionals;
  if (subject === 'user') return manageUsers(positionals.slice(1), db);
  if (subject !== 'invite' || extra.length > 0 || (action !== 'revoke' && target !== undefined)) throw new UsageError();

  if (action === 'create') {
    const options = z.object({ count: z.coerce.number().int().min(1).max(100), days: z.coerce.number().int().min(1).max(365), note: z.string().max(200) }).safeParse(values);
    if (!options.success) throw new UsageError('数量应为 1～100，有效天数应为 1～365，备注最多 200 字');
    const codes = await db.asSystem(query => createInvites(query, options.data));
    const origin = new URL(process.env['PUBLIC_URL'] ?? '').origin;
    console.log(`已生成 ${codes.length} 个邀请码，${options.data.days} 天内有效，每个只能注册一个用户。请现在保存，之后无法再次查看。\n`);
    for (const code of codes) console.log(`${code}   ${origin}/?invite=${code}`);
    return 0;
  }
  if (action === 'list') {
    const invites = await db.asSystem(listInvites);
    if (invites.length === 0) console.log('还没有邀请码。');
    for (const { id, status, usedBy, expiresAt, note } of invites) {
      const detail = status === 'used' ? `使用者 ${usedBy ?? '（账号已删除）'}` : `有效期到 ${expiresAt.toISOString().slice(0, 10)}`;
      console.log(`${id}  ${STATUS[status]}  ${detail}  ${stripVTControlCharacters(note)}`.trimEnd());
    }
    return 0;
  }
  if (action === 'revoke' && target && /^\d{1,9}$/.test(target)) {
    if (await db.asSystem(query => revokeInvite(query, Number(target)))) {
      console.log(`邀请码 ${target} 已作废。`);
      return 0;
    }
    console.error(`邀请码 ${target} 不存在、已经使用或已经作废。`);
    return 1;
  }
  throw new UsageError();
}

async function manageUsers([action, login, amount, ...extra]: string[], db: Database): Promise<number> {
  const defaultLimit = defaultQuotaSchema.parse(process.env['USER_QUOTA_USD'] || undefined);
  if (action === 'list' && login === undefined) {
    const users = await db.asSystem(query => listUsage(query, defaultLimit));
    if (users.length === 0) console.log('还没有用户。');
    for (const { login, used, limit, isDefault, tasks } of users) console.log(`${login}  已用 $${used.toFixed(4)} / $${limit.toFixed(2)}${isDefault ? '（默认）' : ''}  ${tasks} 个任务${limit === 0 ? '  已停用' : used >= limit ? '  额度已用完' : ''}`);
    console.log(`\n合计已用 $${users.reduce((sum, user) => sum + user.used, 0).toFixed(4)}`);
    return 0;
  }
  if (action !== 'quota' || !login || amount === undefined || extra.length > 0) throw new UsageError();
  if (amount !== 'default' && !/^\d{1,6}(\.\d{1,4})?$/.test(amount)) throw new UsageError('金额应为不小于 0 的数字，最多 4 位小数');
  const matched = await db.asSystem(query => setQuota(query, login, amount === 'default' ? null : Number(amount)));
  if (matched === 1) {
    console.log(`${login} 的总额度已改为 $${(amount === 'default' ? defaultLimit : Number(amount)).toFixed(2)}，立即生效。因额度用完而停下的任务，用户点“继续任务”后会接着做。`);
    return 0;
  }
  console.error(matched === 0 ? `没有找到用户 ${login}。` : `有 ${matched} 个用户的名字都是 ${login}（其中有人改过名），没有修改。请让他们重新登录后再试。`);
  return 1;
}

class UsageError extends Error {}

const url = process.env['DATABASE_URL'];
if (!url) {
  console.error('缺少 DATABASE_URL。请这样运行：docker compose exec app crewdev-admin …');
  process.exit(2);
}
const db = new Database(url);
try {
  await db.migrate();
  process.exitCode = await main(process.argv.slice(2), db);
} catch (error) {
  const wrongUsage = error instanceof UsageError || (error as { code?: string }).code?.startsWith('ERR_PARSE_ARGS');
  console.error(wrongUsage ? `${(error as Error).message}\n${USAGE}`.trim() : `没有完成：${(error as Error).message}`);
  process.exitCode = wrongUsage ? 2 : 1;
} finally {
  await db.close();
}
