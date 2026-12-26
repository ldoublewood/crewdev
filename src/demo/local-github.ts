import { spawn, spawnSync } from 'node:child_process';
import { createHash, createVerify, generateKeyPairSync, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { GitHubOptions } from '../server/github.js';

interface LocalRepository {
  id: number;
  installation: number;
  fullName: string;
  /** 本机上的 Git 仓库，通过真实的 Git 协议提供。 */
  path: string;
  /** 用户名 → 权限。 */
  access: Record<string, 'admin' | 'write' | 'read' | 'none'>;
  /** 没有授权给 App。真实的 GitHub 仍会在用户的列表里返回它。 */
  notGranted?: boolean;
  /** 用户安装 App 时选了“全部仓库”。 */
  allGranted?: boolean;
}

/**
 * 在本机模拟 GitHub，供自动测试和演示模式使用，正式的后台不会用到它。
 * 按官方文档检查签名、授权码和令牌范围，代码通过真实的 Git 协议提供。
 * viewer 是在浏览器里点“用 GitHub 登录”时的用户；publicBase 是浏览器访问它的地址，默认与监听地址相同。
 */
export async function startLocalGitHub(viewer = 'alice', publicBase?: string) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const users: Record<string, number> = { alice: 101, bob: 102, demo: 103, mallory: 666 };
  const repositories: LocalRepository[] = [];
  const pulls: PullRequestRecord[] = [];
  /** 让下一次创建合并请求在成功之后断开，模拟结果丢失。 */
  const faults = { dropNextPull: false, rejectPulls: false };
  const codes = new Map<string, { login: string; challenge: string }>();
  const userTokens = new Map<string, string>();
  const repositoryTokens = new Map<string, { ids: number[]; permissions: Record<string, string> }>();

  const server = createServer((request, response) => {
    handle(request, response).catch(() => reply(response, 500, {}));
  });

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url!, 'http://x');
    if (/\.git\//.test(url.pathname)) return serveGit(request, response, url);
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString()) as Record<string, any>) : {};
    const bearer = request.headers.authorization?.replace('Bearer ', '') ?? '';

    // 在浏览器里打开的授权页：当作用户已经点了同意。
    if (url.pathname === '/login/oauth/authorize') {
      const callback = new URL(url.searchParams.get('redirect_uri')!);
      response.writeHead(302, { location: callback.origin + authorize(url.href, viewer) }).end();
      return;
    }
    if (url.pathname === '/login/oauth/access_token') {
      const code = codes.get(body['code']);
      codes.delete(body['code']);
      const valid = code && body['client_secret'] === 'client-secret-value' && createHash('sha256').update(body['code_verifier']).digest('base64url') === code.challenge;
      if (!valid) return reply(response, 200, { error: 'bad_verification_code' });
      const token = `ghu_${randomBytes(20).toString('hex')}`;
      userTokens.set(token, code.login);
      return reply(response, 200, { access_token: token });
    }
    const shown = pulls.find(p => url.pathname === `/${p.repo}/pull/${p.number}`);
    if (shown) {
      const { path } = repositories.find(r => r.fullName === shown.repo)!;
      const diff = spawnSync('git', ['diff', `${shown.base}...${shown.head}`], { cwd: path, encoding: 'utf8' }).stdout;
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" }).end(pullPage(shown, diff));
      return;
    }
    const install = url.pathname.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
    if (install) {
      if (!validAppToken(bearer)) return reply(response, 401, {});
      const granted = repositories.filter(r => r.installation === Number(install[1]) && !r.notGranted).map(r => r.id);
      const ids = (body['repository_ids'] as number[] | undefined) ?? granted;
      if (!ids.every(id => granted.includes(id))) return reply(response, 422, {});
      const token = `ghs_${randomBytes(20).toString('hex')}`;
      repositoryTokens.set(token, { ids, permissions: body['permissions'] });
      return reply(response, 201, { token });
    }
    const login = userTokens.get(bearer);
    if (login) {
      const mine = repositories.filter(r => (r.access[login] ?? 'none') !== 'none');
      if (url.pathname === '/user') return reply(response, 200, { id: users[login], login });
      if (url.pathname === '/user/installations') return reply(response, 200, { installations: [...new Set(mine.map(r => r.installation))].map(id => ({ id, repository_selection: mine.some(r => r.installation === id && r.allGranted) ? 'all' : 'selected' })) });
      const list = url.pathname.match(/^\/user\/installations\/(\d+)\/repositories$/);
      const page = Number(url.searchParams.get('page')) - 1;
      const size = Number(url.searchParams.get('per_page'));
      if (list) return reply(response, 200, { repositories: mine.filter(r => r.installation === Number(list[1])).slice(page * size, (page + 1) * size).map(describe) });
    }
    const scope = repositoryTokens.get(bearer);
    if (scope) {
      const allowed = repositories.filter(r => scope.ids.includes(r.id));
      if (url.pathname === '/installation/repositories') {
        const [page, size] = [Number(url.searchParams.get('page')) - 1, Number(url.searchParams.get('per_page'))];
        return reply(response, 200, { repositories: allowed.slice(page * size, (page + 1) * size).map(describe) });
      }
      const byId = allowed.find(r => url.pathname === `/repositories/${r.id}`);
      if (byId) return reply(response, 200, { ...describe(byId), default_branch: 'main' });
      const permission = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/collaborators\/([^/]+)\/permission$/);
      const repo = allowed.find(r => r.fullName === permission?.[1]);
      const pullPath = allowed.find(r => url.pathname === `/repos/${r.fullName}/pulls`);
      if (pullPath && scope.permissions['pull_requests'] === 'write') {
        const show = (p: (typeof pulls)[number]) => ({ number: p.number, html_url: `${publicBase ?? base}/${p.repo}/pull/${p.number}` });
        if (request.method === 'GET') {
          const head = url.searchParams.get('head')!.split(':')[1];
          return reply(response, 200, pulls.filter(p => p.repo === pullPath.fullName && p.head === head).map(show));
        }
        // 和真实的 GitHub 一样：目标分支不存在时拒绝。
        if (spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${body['base']}`], { cwd: pullPath.path }).status !== 0 || faults.rejectPulls) {
          return reply(response, 422, { message: 'Validation Failed', errors: [{ message: 'No commits between main and x' }] });
        }
        const pull = { repo: pullPath.fullName, number: pulls.length + 1, head: body['head'], base: body['base'], title: body['title'], body: body['body'] };
        pulls.push(pull);
        if (faults.dropNextPull) {
          faults.dropNextPull = false;
          return void response.destroy();
        }
        return reply(response, 201, show(pull));
      }
      if (repo && permission) return reply(response, 200, { permission: repo.access[permission[2]!] ?? 'none', user: { id: users[permission[2]!] ?? 0 } });
    }
    return reply(response, bearer ? 404 : 401, {});
  }

  /** 用 git 自带的 http-backend 提供真实的拉取，并检查令牌只能访问指定的仓库。 */
  function serveGit(request: IncomingMessage, response: ServerResponse, url: URL) {
    const [, fullName, rest] = url.pathname.match(/^\/([^/]+\/[^/]+)\.git(\/.*)$/) ?? [];
    const repo = repositories.find(r => r.fullName === fullName);
    const [name, token] = Buffer.from(request.headers.authorization?.replace('Basic ', '') ?? '', 'base64').toString().split(':');
    const scope = repositoryTokens.get(token ?? '');
    const pushing = url.pathname.endsWith('git-receive-pack') || url.searchParams.get('service') === 'git-receive-pack';
    if (!repo || name !== 'x-access-token' || !scope?.ids.includes(repo.id) || (pushing && scope.permissions['contents'] !== 'write')) {
      response.writeHead(401, { 'www-authenticate': 'Basic' }).end();
      return;
    }
    const child = spawn('git', ['http-backend'], {
      env: { PATH: process.env['PATH'], GIT_HTTP_EXPORT_ALL: '1', REMOTE_USER: 'app', GIT_PROJECT_ROOT: repo.path, PATH_INFO: `/.git${rest}`, REQUEST_METHOD: request.method, QUERY_STRING: url.search.slice(1), CONTENT_TYPE: request.headers['content-type'], HTTP_CONTENT_ENCODING: request.headers['content-encoding'], GIT_PROTOCOL: request.headers['git-protocol'] as string | undefined },
    });
    request.pipe(child.stdin);
    const chunks: Buffer[] = [];
    child.stdout.on('data', chunk => chunks.push(chunk as Buffer));
    child.on('close', () => {
      const out = Buffer.concat(chunks);
      const split = out.indexOf('\r\n\r\n');
      const headers = Object.fromEntries(out.subarray(0, split).toString().split('\r\n').map(line => line.split(': ') as [string, string]));
      response.writeHead(Number(headers['Status']?.slice(0, 3) ?? 200), headers).end(out.subarray(split + 4));
    });
  }

  function validAppToken(token: string): boolean {
    const [header, payload, signature] = token.split('.');
    if (!signature) return false;
    const { iss, exp, iat } = JSON.parse(Buffer.from(payload!, 'base64url').toString()) as { iss: string; exp: number; iat: number };
    const now = Date.now() / 1000;
    return iss === '12345' && exp > now && exp - iat <= 600 && createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(publicKey, signature, 'base64url');
  }

  /** 用户在 GitHub 页面上点了同意，返回要跳转回来的地址。 */
  function authorize(location: string, login: string): string {
    const query = new URL(location).searchParams;
    const code = randomBytes(8).toString('hex');
    codes.set(code, { login, challenge: query.get('code_challenge')! });
    return `/auth/callback?${new URLSearchParams({ code, state: query.get('state')! })}`;
  }

  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const options: GitHubOptions = { appId: '12345', clientId: 'client-id', clientSecret: 'client-secret-value', privateKey, webUrl: publicBase ?? base, apiUrl: base };
  return {
    /** 实际监听的地址。 */
    address: base,
    options,
    users,
    repositories,
    pulls,
    faults,
    /** 发出过的全部令牌，用来检查它们有没有泄露。 */
    issuedTokens: () => [...userTokens.keys(), ...repositoryTokens.keys()],
    grants: () => [...repositoryTokens.values()],
    authorize,
    close: () => new Promise<void>(done => {
      server.closeAllConnections();
      server.close(() => done());
    }),
  };
}
export type LocalGitHub = Awaited<ReturnType<typeof startLocalGitHub>>;

const describe = (r: LocalRepository) => ({ id: r.id, full_name: r.fullName, private: true });

function reply(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

interface PullRequestRecord {
  repo: string;
  number: number;
  head: string;
  base: string;
  title: string;
  body: string;
}

function pullPage(pull: PullRequestRecord, diff: string): string {
  const escape = (text: string) => text.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>合并请求 #${pull.number}</title>
<style>body{font:16px/1.7 system-ui,sans-serif;max-width:56rem;margin:2rem auto;padding:0 1rem}pre{background:#f3f5f8;padding:1rem;white-space:pre-wrap;overflow-wrap:anywhere}</style>
<p><strong>这是本机模拟的 GitHub 页面，不是真实的 GitHub。</strong></p>
<h1>${escape(pull.title)} #${pull.number}</h1>
<p>${escape(pull.repo)}：请求把 <code>${escape(pull.head)}</code> 合并到 <code>${escape(pull.base)}</code></p>
<pre>${escape(pull.body)}</pre><h2>代码改动</h2><pre>${escape(diff)}</pre></html>`;
}
