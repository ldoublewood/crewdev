import { createHash, randomBytes } from 'node:crypto';
import type { SandboxProvider } from '../sandbox/types.js';
import type { Database, Query } from './database.js';
import { randomLetters, redeemInvite } from './invites.js';
import type { GitHubRepository, GitHubUser } from './github.js';

/**
 * closed：只有名单里的 GitHub 用户能登录。
 * invite：新用户凭邀请码注册，名单里的不需要；已经注册的正常登录。
 * open：任何人都能注册。
 */
export type Registration = { mode: 'closed' | 'invite'; allowedLogins: string[] } | { mode: 'open' };

/** 登录被拒绝的原因，网页会显示对应的说明。 */
export type RefusalReason = 'closed' | 'invite-required' | 'invite-invalid';

export class LoginRefused extends Error {
  constructor(readonly reason: RefusalReason) {
    super(reason);
    this.name = 'LoginRefused';
  }
}

/** 普通容器与主机共用内核，不能运行陌生人的代码。配置冲突时拒绝启动，而不是只给出警告。 */
export function assertRegistrationIsSafe(registration: Registration, provider: Pick<SandboxProvider, 'name' | 'safeForStrangers'>): void {
  if (registration.mode === 'open' && !provider.safeForStrangers) {
    throw new Error(`使用 ${provider.name} 沙箱时不能开放公开注册：它不能安全运行陌生人的代码。请改用 e2b，或者把 REGISTRATION 设为 invite`);
  }
}

export const SESSION_DAYS = 30;
const MAX_REPOSITORIES = 5000;
const DEVICE_MINUTES = 10;

/** 登录与会话。 */
export class Accounts {
  constructor(
    private readonly db: Database,
    private readonly registration: Registration,
  ) {}

  /** 新用户是否需要邀请码。 */
  get needsInvite(): boolean {
    return this.registration.mode === 'invite';
  }

  /**
   * 登记用户和他授权的仓库，返回新会话的令牌。不在这次列表里的仓库视为已撤销授权。
   * 不允许登录或注册时抛出 LoginRefused，并且不留下任何记录。
   */
  async logIn(user: GitHubUser, repositories: GitHubRepository[], invite?: string): Promise<string> {
    const listed = this.registration.mode === 'open' || this.registration.allowedLogins.some(allowed => allowed.toLowerCase() === user.login.toLowerCase());
    if (this.registration.mode === 'closed' && !listed) throw new LoginRefused('closed');
    return this.db.asSystem(async query => {
      const [created] = await query<{ id: string }>('insert into users (github_id, login) values ($1, $2) on conflict (github_id) do nothing returning id', [user.id, user.login]);
      // 抛出错误时整个事务撤销，刚建立的账号也不会留下。
      if (created && !listed) {
        if (!invite) throw new LoginRefused('invite-required');
        if (!(await redeemInvite(query, invite, created.id))) throw new LoginRefused('invite-invalid');
      }
      const [row] = await query<{ id: string }>('update users set login = $2 where github_id = $1 returning id', [user.id, user.login]);
      const userId = row!.id;
      if (created) await query(`insert into audit_log (user_id, action, detail) values ($1, 'register', $2)`, [userId, listed ? '' : 'invite']);
      await query('update repositories set authorized = false where user_id = $1', [userId]);
      for (const repo of repositories.slice(0, MAX_REPOSITORIES)) {
        await query(
          `insert into repositories (user_id, github_id, installation_id, full_name, private, all_granted) values ($1, $2, $3, $4, $5, $6)
           on conflict (user_id, github_id) do update set installation_id = excluded.installation_id, full_name = excluded.full_name, private = excluded.private, all_granted = excluded.all_granted, authorized = true`,
          [userId, repo.id, repo.installationId, repo.fullName, repo.private, repo.allGranted],
        );
      }
      return createSession(query, userId, 'login');
    });
  }

  /** 命令行开始登录。返回给命令行的 deviceCode 只有它自己知道，userCode 显示给用户核对。 */
  async startDevice(): Promise<{ deviceCode: string; userCode: string }> {
    const deviceCode = randomBytes(32).toString('base64url');
    const letters = randomLetters(8);
    const userCode = `${letters.slice(0, 4)}-${letters.slice(4)}`;
    await this.db.asSystem(async query => {
      await query('delete from device_logins where expires_at < now()');
      await query(`insert into device_logins (device_hash, user_code, expires_at) values ($1, $2, now() + $3 * interval '1 minute')`, [hash(deviceCode), userCode, DEVICE_MINUTES]);
    });
    return { deviceCode, userCode };
  }

  /** 用户在网页上同意。代码不存在、已过期或已被使用时返回 false。 */
  async approveDevice(userId: string, userCode: string): Promise<boolean> {
    const rows = await this.db.asSystem(query => query('update device_logins set user_id = $1 where user_code = $2 and user_id is null and expires_at > now() returning 1', [userId, userCode]));
    return rows.length > 0;
  }

  /** 命令行查询结果。同意之后只能领取一次令牌。 */
  async redeemDevice(deviceCode: string): Promise<{ status: 'pending' | 'expired' } | { status: 'approved'; token: string }> {
    return this.db.asSystem(async query => {
      const [row] = await query<{ user_id: string | null }>('select user_id from device_logins where device_hash = $1 and expires_at > now() for update', [hash(deviceCode)]);
      if (!row) return { status: 'expired' };
      if (!row.user_id) return { status: 'pending' };
      await query('delete from device_logins where device_hash = $1', [hash(deviceCode)]);
      return { status: 'approved', token: await createSession(query, row.user_id, 'login.cli') };
    });
  }

  async userOf(token: string): Promise<string | undefined> {
    const [row] = await this.db.asSystem(query => query<{ user_id: string }>('select user_id from sessions where token_hash = $1 and expires_at > now()', [hash(token)]));
    return row?.user_id;
  }

  async logOut(token: string): Promise<void> {
    await this.db.asSystem(query => query('delete from sessions where token_hash = $1', [hash(token)]));
  }
}

async function createSession(query: Query, userId: string, action: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await query('delete from sessions where expires_at < now()');
  await query(`insert into sessions (token_hash, user_id, expires_at) values ($1, $2, now() + $3 * interval '1 day')`, [hash(token), userId, SESSION_DAYS]);
  await query('insert into audit_log (user_id, action) values ($1, $2)', [userId, action]);
  return token;
}

function hash(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}
