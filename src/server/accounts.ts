import { createHash, randomBytes } from 'node:crypto';
import type { SandboxProvider } from '../sandbox/types.js';
import type { Database } from './database.js';
import type { GitHubRepository, GitHubUser } from './github.js';

/** closed：只有名单里的 GitHub 用户能登录；open：任何人都能注册。 */
export type Registration = { mode: 'closed'; allowedLogins: string[] } | { mode: 'open' };

/** 普通容器与主机共用内核，不能运行陌生人的代码。配置冲突时拒绝启动，而不是只给出警告。 */
export function assertRegistrationIsSafe(registration: Registration, provider: Pick<SandboxProvider, 'name' | 'safeForStrangers'>): void {
  if (registration.mode === 'open' && !provider.safeForStrangers) {
    throw new Error(`使用 ${provider.name} 沙箱时不能开放公开注册：它不能安全运行陌生人的代码。请改用 e2b，或者把 REGISTRATION 设为 closed`);
  }
}

export const SESSION_DAYS = 30;
const MAX_REPOSITORIES = 5000;

/** 登录与会话。 */
export class Accounts {
  constructor(
    private readonly db: Database,
    private readonly registration: Registration,
  ) {}

  mayLogIn({ login }: GitHubUser): boolean {
    return this.registration.mode === 'open' || this.registration.allowedLogins.some(allowed => allowed.toLowerCase() === login.toLowerCase());
  }

  /** 登记用户和他授权的仓库，返回新会话的令牌。不在这次列表里的仓库视为已撤销授权。 */
  async logIn(user: GitHubUser, repositories: GitHubRepository[]): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    await this.db.asSystem(async query => {
      const [row] = await query<{ id: string }>('insert into users (github_id, login) values ($1, $2) on conflict (github_id) do update set login = excluded.login returning id', [user.id, user.login]);
      const userId = row!.id;
      await query('update repositories set authorized = false where user_id = $1', [userId]);
      for (const repo of repositories.slice(0, MAX_REPOSITORIES)) {
        await query(
          `insert into repositories (user_id, github_id, installation_id, full_name, private) values ($1, $2, $3, $4, $5)
           on conflict (user_id, github_id) do update set installation_id = excluded.installation_id, full_name = excluded.full_name, private = excluded.private, authorized = true`,
          [userId, repo.id, repo.installationId, repo.fullName, repo.private],
        );
      }
      await query('delete from sessions where expires_at < now()');
      await query(`insert into sessions (token_hash, user_id, expires_at) values ($1, $2, now() + $3 * interval '1 day')`, [hash(token), userId, SESSION_DAYS]);
      await query(`insert into audit_log (user_id, action) values ($1, 'login')`, [userId]);
    });
    return token;
  }

  async userOf(token: string): Promise<string | undefined> {
    const [row] = await this.db.asSystem(query => query<{ user_id: string }>('select user_id from sessions where token_hash = $1 and expires_at > now()', [hash(token)]));
    return row?.user_id;
  }

  async logOut(token: string): Promise<void> {
    await this.db.asSystem(query => query('delete from sessions where token_hash = $1', [hash(token)]));
  }
}

function hash(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}
