import { createSign } from 'node:crypto';
import { z } from 'zod';
import { git } from '../engine/git/repository.js';
import type { CodeSource } from '../sandbox/sandbox-backend.js';

export interface GitHubOptions {
  appId: string;
  clientId: string;
  clientSecret: string;
  /** PEM 格式的私钥，用来证明请求来自这个 App。 */
  privateKey: string;
  /** 测试时指向模拟的 GitHub。 */
  webUrl?: string;
  apiUrl?: string;
}

export interface GitHubUser {
  id: number;
  login: string;
}

export interface GitHubRepository {
  id: number;
  installationId: number;
  fullName: string;
  private: boolean;
}

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'GitHubError';
  }
}

const userSchema = z.object({ id: z.number(), login: z.string() });
const repositorySchema = z.object({ id: z.number(), full_name: z.string().regex(/^[\w.-]+\/[\w.-]+$/), private: z.boolean() });
const PAGE_SIZE = 100;
const TIMEOUT_MS = 20_000;
const CLONE_TIMEOUT_MS = 10 * 60_000;

/**
 * 用到的 GitHub 接口。
 * 用户令牌只在登录时用一次，读完用户和仓库列表就丢弃；访问代码时临时申请只限一个仓库、一小时有效的令牌。
 */
export class GitHub {
  private readonly webUrl: string;
  private readonly apiUrl: string;

  constructor(private readonly options: GitHubOptions) {
    this.webUrl = options.webUrl ?? 'https://github.com';
    this.apiUrl = options.apiUrl ?? 'https://api.github.com';
  }

  authorizeUrl(state: string, codeChallenge: string, redirectUri: string): string {
    const query = new URLSearchParams({ client_id: this.options.clientId, state, redirect_uri: redirectUri, code_challenge: codeChallenge, code_challenge_method: 'S256' });
    return `${this.webUrl}/login/oauth/authorize?${query}`;
  }

  async exchangeCode(code: string, codeVerifier: string, redirectUri: string): Promise<string> {
    const { clientId, clientSecret } = this.options;
    const body = await request(`${this.webUrl}/login/oauth/access_token`, {
      method: 'POST',
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code, code_verifier: codeVerifier, redirect_uri: redirectUri }),
    });
    // 授权码无效时 GitHub 也返回 200，错误写在内容里。
    const parsed = z.object({ access_token: z.string() }).safeParse(body);
    if (!parsed.success) throw new GitHubError('GitHub 没有接受这次登录');
    return parsed.data.access_token;
  }

  async user(userToken: string): Promise<GitHubUser> {
    return userSchema.parse(await this.api('/user', userToken));
  }

  /** 用户能访问、并且安装了本 App 的仓库。 */
  async repositories(userToken: string): Promise<GitHubRepository[]> {
    const installations = await this.pages(userToken, '/user/installations', z.object({ installations: z.array(z.object({ id: z.number() })) }).transform(b => b.installations));
    const lists = await Promise.all(
      installations.map(async ({ id }) => {
        const found = await this.pages(userToken, `/user/installations/${id}/repositories`, z.object({ repositories: z.array(repositorySchema) }).transform(b => b.repositories));
        return found.map(r => ({ id: r.id, installationId: id, fullName: r.full_name, private: r.private }));
      }),
    );
    return lists.flat();
  }

  /**
   * 作为任务起点的代码。每次都重新确认用户仍有权访问：
   * App 可能还装在组织里，而用户已经离开了那个组织。
   */
  source(repository: { installationId: number; githubId: number }, user: GitHubUser): CodeSource {
    return {
      countUncommitted: async () => 0,
      fetchInto: async gitDir => {
        const token = await this.repositoryToken(repository, { contents: 'read', metadata: 'read' });
        const info = repositorySchema.extend({ default_branch: z.string() }).parse(await this.api(`/repositories/${repository.githubId}`, token));
        await this.assertAccess(token, info.full_name, user);
        return this.fetchBranch(gitDir, info.full_name, info.default_branch, token);
      },
    };
  }

  private async assertAccess(token: string, fullName: string, user: GitHubUser): Promise<void> {
    const denied = new GitHubError(`用户没有权限访问 ${fullName}`, 403);
    const body = await this.api(`/repos/${fullName}/collaborators/${encodeURIComponent(user.login)}/permission`, token).catch((error: unknown) => {
      throw error instanceof GitHubError && error.status === 404 ? denied : error;
    });
    const { permission, user: found } = z.object({ permission: z.string(), user: z.object({ id: z.number() }) }).parse(body);
    // 用户改名后，原来的名字可能已经属于别人，所以要核对编号。
    if (permission === 'none' || found.id !== user.id) throw denied;
  }

  /** 只取最近一次提交。令牌只通过环境变量交给这一个 git 进程，不写进仓库配置，也不出现在命令行参数里。 */
  private async fetchBranch(gitDir: string, fullName: string, branch: string, token: string): Promise<string | undefined> {
    const url = `${this.webUrl}/${fullName}.git`;
    const env = {
      GIT_DIR: gitDir,
      GIT_TERMINAL_PROMPT: '0',
      GIT_ALLOW_PROTOCOL: new URL(this.webUrl).protocol.slice(0, -1),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: `http.${this.webUrl}/.extraHeader`,
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
      GIT_CONFIG_KEY_1: 'http.followRedirects',
      GIT_CONFIG_VALUE_1: 'false',
    };
    const ref = `refs/heads/${branch}`;
    if (!(await git(gitDir, ['ls-remote', url, ref], env, TIMEOUT_MS)).trim()) return undefined;
    await git(gitDir, ['fetch', '--quiet', '--no-tags', '--depth=1', url, ref], env, CLONE_TIMEOUT_MS);
    return (await git(gitDir, ['rev-parse', 'FETCH_HEAD'], { GIT_DIR: gitDir })).trim();
  }

  private async repositoryToken(repository: { installationId: number; githubId: number }, permissions: Record<string, 'read' | 'write'>): Promise<string> {
    const body = await this.api(`/app/installations/${repository.installationId}/access_tokens`, this.appToken(), {
      method: 'POST',
      body: JSON.stringify({ repository_ids: [repository.githubId], permissions }),
    });
    return z.object({ token: z.string() }).parse(body).token;
  }

  /** 证明自己是这个 App 的签名（JWT），几分钟内有效。开始时间提前一分钟，容忍两边时钟的误差。 */
  private appToken(): string {
    const now = Math.floor(Date.now() / 1000);
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: now - 60, exp: now + 300, iss: this.options.appId })}`;
    return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(this.options.privateKey, 'base64url')}`;
  }

  private async pages<T>(token: string, path: string, schema: z.ZodType<T[]>): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; ; page++) {
      const items = schema.parse(await this.api(`${path}?per_page=${PAGE_SIZE}&page=${page}`, token));
      all.push(...items);
      if (items.length < PAGE_SIZE) return all;
    }
  }

  private api(path: string, token: string, init: RequestInit = {}): Promise<unknown> {
    return request(`${this.apiUrl}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' } });
  }
}

/** 错误信息只含地址和状态码，不含请求头和返回内容，避免带出令牌。 */
async function request(url: string, init: RequestInit): Promise<unknown> {
  const { pathname } = new URL(url);
  const response = await fetch(url, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'crewdev', ...init.headers },
  }).catch(() => {
    throw new GitHubError(`连接 GitHub 失败：${pathname}`);
  });
  if (!response.ok) throw new GitHubError(`GitHub 返回 ${response.status}：${pathname}`, response.status);
  return response.json();
}
