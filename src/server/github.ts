import { createSign } from 'node:crypto';
import { z } from 'zod';
import { CrewError } from '../engine/errors.js';
import { EMPTY_COMMIT } from '../engine/git/empty-commit.js';
import { git } from '../engine/git/repository.js';
import { PRODUCT } from '../product.js';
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
  /** 用户把账号下的全部仓库都授权给了 App，而不是只选了几个。 */
  allGranted: boolean;
}

export interface PullRequest {
  number: number;
  url: string;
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
const pullSchema = z.object({ number: z.number(), html_url: z.url({ protocol: /^https?$/ }) });
const PAGE_SIZE = 100;
const TIMEOUT_MS = 20_000;
const TRANSFER_TIMEOUT_MS = 10 * 60_000;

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

  /**
   * 用户能访问、并且授权给了本 App 的仓库。
   * 实测用户接口会返回账号下的全部仓库，包括没有授权给 App 的，所以还要以 App 自己能访问的范围为准。
   */
  async repositories(userToken: string): Promise<GitHubRepository[]> {
    const installations = await this.pages(userToken, '/user/installations', z.object({ installations: z.array(z.object({ id: z.number(), repository_selection: z.string().optional() })) }).transform(b => b.installations));
    const lists = await Promise.all(
      installations.map(async ({ id, repository_selection: selection }) => {
        const list = z.object({ repositories: z.array(repositorySchema) }).transform(b => b.repositories);
        const appToken = await this.installationToken(id, { permissions: { metadata: 'read' } });
        const [visible, granted] = await Promise.all([this.pages(userToken, `/user/installations/${id}/repositories`, list), this.pages(appToken, '/installation/repositories', list)]);
        const allowed = new Set(granted.map(r => r.id));
        return visible.filter(r => allowed.has(r.id)).map(r => ({ id: r.id, installationId: id, fullName: r.full_name, private: r.private, allGranted: selection === 'all' }));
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
        try {
          const token = await this.repositoryToken(repository, { contents: 'read', metadata: 'read' });
          const { fullName, defaultBranch } = await this.repositoryInfo(repository, token);
          await this.assertAccess(token, fullName, user, ['read', 'write', 'admin']);
          const commit = await this.fetchBranch(gitDir, fullName, defaultBranch, token);
          if (commit) return commit;
          // 完全空的仓库可以直接开始，推送时再建立主分支。有其他分支时不知道该以哪个为准，趁还没有花费用时停下。
          const { url, env } = this.remote(gitDir, fullName, token);
          if ((await git(gitDir, ['ls-remote', '--heads', url], env, TIMEOUT_MS)).trim()) throw new GitHubError(`${fullName} 的默认分支 ${defaultBranch} 不存在。请在 GitHub 的仓库设置里选择正确的默认分支，再新建任务`, 409);
          return undefined;
        } catch (error) {
          throw isTemporary(error) ? new CrewError('ENVIRONMENT_ERROR', (error as Error).message) : error;
        }
      },
    };
  }

  /**
   * 推送任务分支并创建合并请求。中途失败后可以重复调用：已经推送过或创建过的会直接沿用。
   * 只新建自己的分支，从不强制推送，也不碰主分支。唯一的例外是空仓库：先用空的起始提交建立主分支，否则无法创建合并请求。
   */
  async publish(repository: { installationId: number; githubId: number }, user: GitHubUser, change: { gitDir: string; branch: string; base: string; head: string; title: string; body: string }): Promise<PullRequest> {
    const { gitDir, branch, base, head, title, body } = change;
    const token = await this.repositoryToken(repository, { contents: 'write', metadata: 'read', pull_requests: 'write' });
    const { fullName, defaultBranch } = await this.repositoryInfo(repository, token);
    await this.assertAccess(token, fullName, user, ['write', 'admin']);
    if (!branch.startsWith(`${PRODUCT.branchPrefix}/`) || branch === defaultBranch) throw new GitHubError('不能推送到这个分支', 422);

    const { url, env } = this.remote(gitDir, fullName, token);
    const [ref, mainRef] = [`refs/heads/${branch}`, `refs/heads/${defaultBranch}`];
    const remote = new Map((await git(gitDir, ['ls-remote', url, ref, mainRef], env, TIMEOUT_MS)).split('\n').map(line => line.split('\t').reverse() as [string, string]));
    const main = remote.get(mainRef);
    if (!main && base !== EMPTY_COMMIT) throw new GitHubError(`${fullName} 还没有主分支，无法创建合并请求，所以没有推送`, 409);
    const existing = remote.get(ref);
    if (existing && existing !== head) throw new GitHubError(`GitHub 上已经有内容不同的分支 ${branch}，没有覆盖它`, 409);
    if (base === EMPTY_COMMIT && main && main !== base) {
      // 主分支可能来自另一个任务，也可能是用户自己上传的。后一种与任务没有共同的起点，GitHub 不接受合并请求。
      await git(gitDir, ['fetch', '--quiet', '--no-tags', url, mainRef], env, TRANSFER_TIMEOUT_MS);
      const roots = await git(gitDir, ['rev-list', '--max-parents=0', 'FETCH_HEAD'], { GIT_DIR: gitDir });
      if (!roots.split('\n').includes(base)) throw new GitHubError(`任务开始时 ${fullName} 是空的，现在已经有了别的内容，无法创建合并请求，所以没有推送。请下载补丁自己应用，或者重新新建任务`, 409);
    }
    // 主分支要先推送：GitHub 会把空仓库收到的第一个分支设为默认分支。
    if (!main) await git(gitDir, ['push', '--quiet', url, `${base}:${mainRef}`], env, TRANSFER_TIMEOUT_MS);
    if (!existing) await git(gitDir, ['push', '--quiet', url, `${head}:${ref}`], env, TRANSFER_TIMEOUT_MS);

    const owner = fullName.split('/')[0]!;
    const query = new URLSearchParams({ head: `${owner}:${branch}`, state: 'all' });
    const [found] = z.array(pullSchema).parse(await this.api(`/repos/${fullName}/pulls?${query}`, token));
    const pull = found ?? pullSchema.parse(await this.api(`/repos/${fullName}/pulls`, token, { method: 'POST', body: JSON.stringify({ title, body, head: branch, base: defaultBranch }) }));
    return { number: pull.number, url: pull.html_url };
  }

  private async repositoryInfo(repository: { githubId: number }, token: string): Promise<{ fullName: string; defaultBranch: string }> {
    const info = repositorySchema.extend({ default_branch: z.string() }).parse(await this.api(`/repositories/${repository.githubId}`, token));
    return { fullName: info.full_name, defaultBranch: info.default_branch };
  }

  private async assertAccess(token: string, fullName: string, user: GitHubUser, allowed: string[]): Promise<void> {
    const denied = new GitHubError(`你没有权限${allowed.includes('read') ? '访问' : '写入'} ${fullName}`, 403);
    const body = await this.api(`/repos/${fullName}/collaborators/${encodeURIComponent(user.login)}/permission`, token).catch((error: unknown) => {
      throw error instanceof GitHubError && error.status === 404 ? denied : error;
    });
    const { permission, user: found } = z.object({ permission: z.string(), user: z.object({ id: z.number() }) }).parse(body);
    // 用户改名后，原来的名字可能已经属于别人，所以要核对编号。
    if (!allowed.includes(permission) || found.id !== user.id) throw denied;
  }

  /** 令牌只通过环境变量交给这一个 git 进程，不写进仓库配置，也不出现在命令行参数里。 */
  private remote(gitDir: string, fullName: string, token: string): { url: string; env: NodeJS.ProcessEnv } {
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
    return { url, env };
  }

  /** 只取最近一次提交。 */
  private async fetchBranch(gitDir: string, fullName: string, branch: string, token: string): Promise<string | undefined> {
    const { url, env } = this.remote(gitDir, fullName, token);
    const ref = `refs/heads/${branch}`;
    if (!(await git(gitDir, ['ls-remote', url, ref], env, TIMEOUT_MS)).trim()) return undefined;
    await git(gitDir, ['fetch', '--quiet', '--no-tags', '--depth=1', url, ref], env, TRANSFER_TIMEOUT_MS);
    return (await git(gitDir, ['rev-parse', 'FETCH_HEAD'], { GIT_DIR: gitDir })).trim();
  }

  private async repositoryToken(repository: { installationId: number; githubId: number }, permissions: Record<string, 'read' | 'write'>): Promise<string> {
    return this.installationToken(repository.installationId, { repository_ids: [repository.githubId], permissions }).catch((error: unknown) => {
      if (!(error instanceof GitHubError) || (error.status !== 422 && error.status !== 404)) throw error;
      throw new GitHubError('GitHub App 不能访问这个仓库，或者缺少需要的权限。请在“额度和仓库”页面重新选择仓库，再点“刷新列表”', error.status);
    });
  }

  private async installationToken(installationId: number, scope: { repository_ids?: number[]; permissions: Record<string, 'read' | 'write'> }): Promise<string> {
    const body = await this.api(`/app/installations/${installationId}/access_tokens`, this.appToken(), { method: 'POST', body: JSON.stringify(scope) });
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

/** 网络或服务端的问题，稍后重试可能成功；权限问题则不会。 */
function isTemporary(error: unknown): boolean {
  if (error instanceof GitHubError) return error.status === undefined || error.status === 429 || error.status >= 500;
  return error instanceof CrewError && error.code === 'GIT_FAILED';
}

const errorSchema = z.object({ message: z.string(), errors: z.array(z.object({ message: z.string().optional() })).default([]) });

/** GitHub 对拒绝原因的说明。只取说明文字，不带出其他返回内容。 */
async function explain(response: Response): Promise<string> {
  const body = errorSchema.safeParse(await response.json().catch(() => undefined));
  if (!body.success) return '';
  return `（${[body.data.message, ...body.data.errors.flatMap(e => e.message ?? [])].join('；').slice(0, 300)}）`;
}

/** 错误信息只含地址、状态码和 GitHub 的说明，不含请求头和其他内容，避免带出令牌。 */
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
  if (!response.ok) throw new GitHubError(`GitHub 返回 ${response.status}：${pathname}${await explain(response)}`, response.status);
  return response.json();
}
